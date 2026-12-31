require "test_helper"

# Who a sign-in belongs to, with real signed tokens and a stand-in for Clerk's user record.
class SignInTest < ActionDispatch::IntegrationTest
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
    @records = {}
    records = @records
    @get_before = HTTParty.method(:get)
    HTTParty.define_singleton_method(:get) do |url, **|
      record = records[url.split("/").last]
      Struct.new(:success?, :parsed_response).new(!record.nil?, record)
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

      assert_response :unauthorized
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
    assert_response :service_unavailable
    assert_equal "We couldn't confirm your email address right now. Try again in a moment.", response.parsed_body["error"]
    assert_nil invitation.reload.accepted_at
  end

  test "an invitation can be accepted once Clerk answers again" do
    student = create_user("invited@example.test")
    invitation = invite(student.email)

    post "/api/v1/invitations/#{invitation.token}/accept", headers: headers_for(student.clerk_id)
    assert_response :service_unavailable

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

    sign_in("new", [], email: OWNER, email_verified: true)
    assert_predicate student.reload, :admin?
  end

  test "a verified and invited address opens an account while sign-ups are closed" do
    invite("invited@example.test")
    in_production { sign_in("new", [ [ "invited@example.test", "verified", :primary ] ]) }

    assert_response :success
    assert_equal "invited@example.test", User.find_by(clerk_id: "new").email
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

  def record(clerk_id, addresses)
    entries = addresses.each_with_index.map do |(email, status, _), index|
      { "id" => "address_#{index}", "email_address" => email, "verification" => status && { "status" => status } }
    end
    primary = addresses.index { |address| address[2] == :primary }
    @records[clerk_id] = { "email_addresses" => entries, "primary_email_address_id" => primary && "address_#{primary}" }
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
