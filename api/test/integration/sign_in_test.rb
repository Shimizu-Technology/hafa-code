require "test_helper"

# Who a sign-in belongs to, with real signed tokens and a stand-in for Clerk's user record.
class SignInTest < ActionDispatch::IntegrationTest
  include ActiveSupport::Testing::TimeHelpers

  ISSUER = "https://clerk.example.com"
  OWNER = "owner@example.test"

  setup do
    @key = OpenSSL::PKey::RSA.generate(2048)
    @env_before = ENV.to_h.slice("CLERK_ISSUER", "CLERK_AUDIENCE", "CLERK_SECRET_KEY", "OWNER_ADMIN_EMAILS", "ALLOW_OPEN_SIGNUPS")
    ENV["CLERK_ISSUER"] = ISSUER
    ENV.delete("CLERK_AUDIENCE")
    ENV["CLERK_SECRET_KEY"] = "test-only"
    ENV["OWNER_ADMIN_EMAILS"] = OWNER
    @cache_before = Rails.cache
    Rails.cache = ActiveSupport::Cache::MemoryStore.new
    jwks = JSON.parse({ keys: [ JWT::JWK.new(@key, kid: "key-1", use: "sig", alg: "RS256").export ] }.to_json)
    Rails.cache.write(ClerkAuth::JWKS_CACHE_KEY, jwks)
    ClerkProfiles.forget
    @records = {}
    @asked = Hash.new(0)
    records = @records
    asked = @asked
    @get_before = HTTParty.method(:get)
    HTTParty.define_singleton_method(:get) do |url, **|
      asked[url.split("/").last] += 1
      record = records[url.split("/").last]
      raise Net::OpenTimeout if record == :timeout
      Struct.new(:success?, :code, :parsed_response).new(!record.nil?, record ? 200 : 404, record)
    end
  end

  teardown do
    HTTParty.define_singleton_method(:get, @get_before)
    Rails.cache = @cache_before
    %w[CLERK_ISSUER CLERK_AUDIENCE CLERK_SECRET_KEY OWNER_ADMIN_EMAILS ALLOW_OPEN_SIGNUPS].each { |name| ENV[name] = @env_before[name] }
  end

  # An address in Clerk's user record, or one in the token.
  UNVERIFIED = {
    "the only address in the record" => ->(email) { [ [ [ email, "unverified" ] ], {} ] },
    "the primary address in the record" => ->(email) { [ [ [ email, "unverified", :primary ] ], {} ] },
    "an address without a status" => ->(email) { [ [ [ email, nil, :primary ] ], {} ] },
    "an address in the token" => ->(email) { [ [], { email: email } ] },
    "an address in the token that says so" => ->(email) { [ [], { email: email, email_verified: false } ] },
    "an address that the token calls verified" => ->(email) { [ [], { email: email, email_verified: true } ] },
    "a primary address in the token" => ->(email) { [ [], { primary_email_address: email } ] }
  }.freeze

  UNVERIFIED.each do |name, sign_in_as|
    test "#{name}, not verified, matches no account" do
      student = create_user("student@example.test")
      sign_in("new", *sign_in_as.call(student.email))

      assert_equal "clerk_student@example.test", student.reload.clerk_id
      assert_not_equal student.id, User.find_by(clerk_id: "new")&.id
    end

    test "#{name}, not verified, does not change an account's email" do
      student = create_user("student@example.test")
      sign_in(student.clerk_id, *sign_in_as.call("other@example.test"))

      assert_response :success
      assert_equal "student@example.test", student.reload.email
    end

    test "#{name}, not verified, gives no role" do
      student = create_user("student@example.test")
      sign_in(student.clerk_id, *sign_in_as.call(OWNER))
      sign_in("new", *sign_in_as.call(OWNER))

      assert_empty User.admin
    end

    test "#{name}, not verified, does not count as invited" do
      invitation = invite("invited@example.test")
      in_production { sign_in("new", *sign_in_as.call(invitation.email)) }

      assert_response :service_unavailable
      assert_nil User.find_by(clerk_id: "new")
    end
  end

  test "an email that was stored without being verified gives no role and accepts no invitation" do
    stored = create_user(OWNER)
    invitation = invite(OWNER)
    record(stored.clerk_id, [ [ OWNER, "unverified", :primary ] ])

    sign_in(stored.clerk_id)
    assert_response :success
    assert_predicate stored.reload, :student?

    post "/api/v1/invitations/#{invitation.token}/accept", headers: headers_for(stored.clerk_id)
    assert_unconfirmed
    assert_nil invitation.reload.accepted_at
  end

  test "an invitation can be accepted once Clerk answers again" do
    student = create_user("invited@example.test")
    invitation = invite(student.email)

    post "/api/v1/invitations/#{invitation.token}/accept", headers: headers_for(student.clerk_id)
    assert_unconfirmed

    record(student.clerk_id, [ [ student.email, "verified", :primary ] ])
    post "/api/v1/invitations/#{invitation.token}/accept", headers: headers_for(student.clerk_id)
    assert_response :success
    assert_not_nil invitation.reload.accepted_at
  end

  test "a verified address that was not invited hears that the invitation is for someone else" do
    student = create_user("student@example.test")
    invitation = invite("invited@example.test")
    record(student.clerk_id, [ [ student.email, "verified", :primary ] ])

    post "/api/v1/invitations/#{invitation.token}/accept", headers: headers_for(student.clerk_id)
    assert_response :forbidden
    assert_equal "This invitation is for a different account.", response.parsed_body["error"]
  end

  test "a known sign-in keeps its account, email and role when Clerk's record can't be read" do
    owner = create_user(OWNER, role: :admin)
    sign_in(owner.clerk_id)

    assert_response :success
    assert_predicate owner.reload, :admin?
    assert_equal OWNER, owner.email
  end

  test "a verified address finds its account, follows a change of email, gives the owner's role and accepts an invitation" do
    student = create_user("student@example.test")
    sign_in("new", [ [ "other@example.test", "unverified" ], [ "Student@example.test", "verified", :primary ] ])
    assert_equal "new", student.reload.clerk_id

    # The primary one before the others, and one that is verified before a primary one that is not.
    sign_in("new", [ [ "second@example.test", "verified" ], [ "changed@example.test", "verified", :primary ] ])
    assert_equal "changed@example.test", student.reload.email
    sign_in("new", [ [ "third@example.test", "unverified", :primary ], [ "second@example.test", "verified" ] ])
    assert_equal "second@example.test", student.reload.email

    invitation = invite("second@example.test")
    post "/api/v1/invitations/#{invitation.token}/accept", headers: headers_for("new")
    assert_response :success

    sign_in("new", [ [ OWNER, "verified", :primary ] ])
    assert_predicate student.reload, :admin?
  end

  { "open" => ->(test, &block) { block.call }, "closed" => ->(test, &block) { test.send(:in_production, &block) } }.each do |sign_ups, run|
    test "a student whose Clerk ID changed gets the same account back after Clerk was out of reach, with sign-ups #{sign_ups}" do
      student = create_user("student@example.test")
      project = student.projects.create!(title: "Loops", kind: "python", project_files: [ ProjectFile.new(path: "main.py", language: "python", content: "") ])
      organization = invite("someone@example.test").organization
      OrganizationMembership.create!(organization: organization, user: student, role: :student)

      run.call(self) do
        2.times do
          @records["new"] = :timeout
          assert_no_difference("User.count") { sign_in("new", nil, email: student.email) }
          assert_unconfirmed
        end
        sign_in("new", [ [ student.email, "verified", :primary ] ])
      end

      assert_response :success
      assert_equal student.id, response.parsed_body.dig("user", "id")
      assert_equal [ [ organization.id, "student" ] ], response.parsed_body["organizations"].map { |entry| entry.values_at("id", "role") }
      get "/api/v1/projects", headers: headers_for("new")
      assert_equal [ project.id ], response.parsed_body["projects"].map { |entry| entry["id"] }
    end
  end

  test "a new student gets one account, with the real address, after Clerk was out of reach" do
    @records["new"] = :timeout
    assert_no_difference("User.count") { sign_in("new") }
    assert_unconfirmed

    assert_difference("User.count", 1) { sign_in("new", [ [ "new@example.test", "verified", :primary ] ]) }
    assert_response :success
    assert_equal "new@example.test", User.find_by(clerk_id: "new").email
  end

  test "a verified address that belongs to another account changes neither, and the log does not name it" do
    other = create_user(OWNER, role: :admin)
    student = create_user("student@example.test")
    record(student.clerk_id, [ [ OWNER, "verified", :primary ] ], first_name: "Changed")
    before = [ other, student ].map { |user| user.reload.attributes }

    log = logged { sign_in(student.clerk_id) }

    assert_response :success
    assert_equal [ student.id, "student@example.test", "student" ], response.parsed_body["user"].values_at("id", "email", "role")
    assert_equal before, [ other, student ].map { |user| user.reload.attributes }
    assert_match(/user #{student.id}\b.*email/i, log)
    assert_not_includes log, OWNER
  end

  test "a verified address that belongs to another account accepts no invitation and gives no role in its class" do
    other = create_user("invited@example.test")
    student = create_user("student@example.test")
    invitation = invite(other.email)
    invitation.update!(role: :instructor)
    membership = OrganizationMembership.create!(organization: invitation.organization, user: student, role: :student)
    record(student.clerk_id, [ [ other.email, "verified", :primary ] ])

    post "/api/v1/invitations/#{invitation.token}/accept", headers: headers_for(student.clerk_id)

    assert_unconfirmed
    assert_nil invitation.reload.accepted_at
    assert_predicate membership.reload, :student?
  end

  # Another request can take the Clerk ID after this one looked: before its own check, or between the check and the write.
  { "before the check" => /LOWER\(email\)/, "after the check" => /SELECT 1 AS one.*"clerk_id"/ }.each do |moment, query|
    test "a sign-in whose Clerk ID was taken #{moment} is not signed in as the matched account" do
      student = create_user("student@example.test")
      first = nil
      log = logged do
        after_query(query) { first = User.create!(clerk_id: "new", email: "first@example.test", role: :student) }
        sign_in("new", [ [ student.email, "verified", :primary ] ])
      end

      assert_not_nil first
      assert_unconfirmed
      assert_equal "clerk_student@example.test", student.reload.clerk_id
      assert_not_includes log, student.email

      # Here both requests share one transaction, so a refused write takes the other request's account back too.
      next if moment == "after the check"
      sign_in("new")
      assert_response :success
      assert_equal first.id, response.parsed_body.dig("user", "id")
    end

    test "a new student whose Clerk ID was taken #{moment} is not signed in to an account that was not saved" do
      first = nil
      after_query(query) { first = User.create!(clerk_id: "new", email: "first@example.test", role: :student) }
      sign_in("new", [ [ "new@example.test", "verified", :primary ] ])

      assert_unconfirmed
      assert_not_nil first
      assert_nil User.find_by(email: "new@example.test")
    end
  end

  test "a sign-in that is refused because sign-ups are closed says why in the log, and not who it was" do
    log = logged { in_production { sign_in("new", [ [ "new@example.test", "verified", :primary ] ]) } }

    assert_response :unauthorized
    assert_match(/Sign-in refused: sign-ups are closed/, log)
    assert_no_match(/new@example.test|Bearer/, log)
  end

  test "an entry without an address does not hide the one that has it" do
    [ nil, " " ].each_with_index do |blank, index|
      sign_in("new#{index}", [ [ blank, "verified", :primary ], [ "usable#{index}@example.test", "verified" ] ])

      assert_response :success
      assert_equal "usable#{index}@example.test", User.find_by(clerk_id: "new#{index}").email
    end
  end

  test "a verified and invited address opens an account while sign-ups are closed" do
    invite("invited@example.test")
    in_production { sign_in("new", [ [ "invited@example.test", "verified", :primary ] ]) }

    assert_response :success
    assert_equal "invited@example.test", User.find_by(clerk_id: "new").email
  end

  test "Clerk is asked about a known person once a minute, and the token is checked every time" do
    student = create_user("student@example.test")
    record(student.clerk_id, [ [ student.email, "verified", :primary ] ])
    3.times { get "/api/v1/projects", headers: headers_for(student.clerk_id) }
    assert_response :success
    assert_equal 1, @asked[student.clerk_id]

    get "/api/v1/projects", headers: headers_for(student.clerk_id, exp: 1.minute.ago.to_i)
    assert_response :unauthorized

    travel 61.seconds do
      get "/api/v1/projects", headers: headers_for(student.clerk_id)
      assert_response :success
      assert_equal 2, @asked[student.clerk_id]
    end
  end

  test "an answer that didn't come, or has no verified address, is not kept" do
    student = create_user("student@example.test")
    @records[student.clerk_id] = :timeout
    sign_in(student.clerk_id)
    change_record(student.clerk_id, [ [ "changed@example.test", "unverified", :primary ] ])
    sign_in(student.clerk_id)
    assert_equal "student@example.test", student.reload.email

    change_record(student.clerk_id, [ [ "changed@example.test", "verified", :primary ] ])
    sign_in(student.clerk_id)
    assert_equal "changed@example.test", student.reload.email
    assert_equal 3, @asked[student.clerk_id]
  end

  test "a known person is looked up once, and once more after waiting for Clerk" do
    student = create_user("student@example.test")
    record(student.clerk_id, [ [ student.email, "verified", :primary ] ])

    assert_equal 2, lookups { get "/api/v1/projects", headers: headers_for(student.clerk_id) }
    assert_equal 1, lookups { get "/api/v1/projects", headers: headers_for(student.clerk_id) }
    assert_response :success
  end

  test "a new person whose account another first request makes meanwhile is signed in to it" do
    first = nil
    after_query(/SELECT.*users.*LOWER/) { first = User.create!(clerk_id: "new", email: "new@example.test", role: :student) }
    sign_in("new", [ [ "New@example.test", "verified", :primary ] ])

    assert_response :success
    assert_equal first.id, response.parsed_body.dig("user", "id")
  end

  test "accepting an invitation asks Clerk for the address as it is now" do
    student = create_user("before@example.test")
    sign_in(student.clerk_id, [ [ "before@example.test", "verified", :primary ] ])
    change_record(student.clerk_id, [ [ "after@example.test", "verified", :primary ] ])

    invitation = invite("before@example.test")
    post "/api/v1/invitations/#{invitation.token}/accept", headers: headers_for(student.clerk_id)
    assert_response :forbidden

    invitation = invite("after@example.test")
    post "/api/v1/invitations/#{invitation.token}/accept", headers: headers_for(student.clerk_id)
    assert_response :success

    @records[student.clerk_id] = :timeout
    invitation = invite("after@example.test")
    post "/api/v1/invitations/#{invitation.token}/accept", headers: headers_for(student.clerk_id)
    assert_unconfirmed
  end

  test "the owner's role asks Clerk for the address as it is now" do
    student = create_user(OWNER)
    ENV["OWNER_ADMIN_EMAILS"] = ""
    sign_in(student.clerk_id, [ [ OWNER, "verified", :primary ] ])
    ENV["OWNER_ADMIN_EMAILS"] = OWNER

    change_record(student.clerk_id, [ [ "student@example.test", "verified", :primary ] ])
    sign_in(student.clerk_id)
    assert_predicate student.reload, :student?
    assert_equal "student@example.test", student.email
  end

  test "a person who is not in the database gets nothing from a kept answer" do
    student = create_user("before@example.test")
    sign_in("new", [ [ student.email, "verified", :primary ] ])
    student.reload.update!(clerk_id: "someone else")

    change_record("new", [ [ "after@example.test", "verified", :primary ] ])
    sign_in("new")
    assert_equal "someone else", student.reload.clerk_id
    assert_equal "after@example.test", User.find_by(clerk_id: "new").email
  end

  private

  def create_user(email, role: :student)
    User.create!(clerk_id: "clerk_#{email}", email: email, role: role)
  end

  def invite(email)
    teacher = User.find_by(email: "teacher@example.test") || create_user("teacher@example.test")
    organization = Organization.create!(name: "Period 1", created_by: teacher)
    OrganizationInvitation.create!(organization: organization, invited_by: teacher, email: email, role: :student)
  end

  def assert_unconfirmed
    assert_response :service_unavailable
    assert_equal "We couldn't confirm your email address right now. Try again in a moment.", response.parsed_body["error"]
    assert_equal "email_unconfirmed", response.parsed_body["code"]
  end

  def logged
    before = Rails.logger
    output = StringIO.new
    Rails.logger = ActiveSupport::Logger.new(output)
    yield
    output.string
  ensure
    Rails.logger = before
  end

  # Runs once, right after the first query that matches: what another request does at that moment.
  def after_query(pattern)
    subscriber = ActiveSupport::Notifications.subscribe("sql.active_record") do |*, payload|
      next unless subscriber && payload[:sql].match?(pattern)
      ActiveSupport::Notifications.unsubscribe(subscriber)
      subscriber = nil
      yield
    end
  end

  # How often one request looks the person up by their Clerk ID.
  def lookups
    count = 0
    counter = ->(*, payload) { count += 1 if payload[:sql].match?(/SELECT.*"users"\."clerk_id" = /) && payload[:sql].exclude?("1 AS one") }
    ActiveSupport::Notifications.subscribed(counter, "sql.active_record") { yield }
    count
  end

  # Clerk's record, with nothing kept of an earlier one: a minute has passed.
  def record(...)
    ClerkProfiles.forget
    change_record(...)
  end

  def change_record(clerk_id, addresses, names = {})
    entries = addresses.each_with_index.map do |(email, status, _), index|
      { "id" => "address_#{index}", "email_address" => email, "verification" => status && { "status" => status } }
    end
    primary = addresses.index { |address| address[2] == :primary }
    @records[clerk_id] = names.stringify_keys.merge("email_addresses" => entries, "primary_email_address_id" => primary && "address_#{primary}")
  end

  def headers_for(clerk_id, claims = {})
    payload = { sub: clerk_id, iss: ISSUER, exp: 5.minutes.from_now.to_i }.merge(claims)
    { "Authorization" => "Bearer #{JWT.encode(payload, @key, "RS256", kid: "key-1")}" }
  end

  def sign_in(clerk_id, addresses = nil, claims = {})
    record(clerk_id, addresses) if addresses
    post "/api/v1/sessions", headers: headers_for(clerk_id, claims)
  end

  def in_production
    before = Rails.env
    ENV.delete("ALLOW_OPEN_SIGNUPS")
    Rails.env = "production"
    yield
  ensure
    Rails.env = before
  end
end
