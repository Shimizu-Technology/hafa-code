require "test_helper"

# Whoever can read the server's log must not find what a person typed there. Every line counts, also the
# database lines that only a more detailed log level writes.
class LogsTest < ActionDispatch::IntegrationTest
<<<<<<< HEAD
=======
  include ActiveJob::TestHelper

>>>>>>> origin/main
  # Everything a request can carry that nobody types: numbers, choices from a list the server checks, and `files`,
  # whose own fields are checked one by one.
  NOT_TYPED = %w[
    id invitation_id membership_id organization_id project_id student_id
    files kind language line_number lock_version owned_only page per_page position resolved role visibility
  ].freeze
  # Any way to read a field: params[:a], params.permit(:a, :b), permitted[:a] and positive_integer_param(:a).
  FIELDS_READ = /(?:params|permitted)\[([^\]]+)\]|(?:_param|\.(?:permit!?|require|expect|fetch|dig|slice|key\?))\(([^)]*)\)/

  setup do
    @teacher = create_user("Tala", "tala.typed@example.test")
    @student = create_user("Saina", "saina.typed@example.test")
    @organization = Organization.create!(name: "Period One", created_by: @teacher)
    @organization.organization_memberships.create!(user: @teacher, role: :owner)
    @organization.organization_memberships.create!(user: @student, role: :student)
  end

  test "every field a request can carry is left out, or is on the list of fields nobody types" do
    lines = Dir[Rails.root.join("app/controllers/**/*.rb")].flat_map { |file| File.readlines(file) }.grep(/\bparams\b|\.permit|permitted\[|_param\(/).grep_v(/^\s*def /)
    names = lines.flat_map do |line|
      found = line.scan(FIELDS_READ).flatten.compact.join(" ").scan(/[:"'](\w+)/).flatten
      assert found.any? || line.match?(/params\[name\]|ActionController::Parameters|\w+_params$/), "Can't tell which field this reads: #{line.strip}"
      found
    end.uniq

    assert_empty %w[title content body school_year page] - names
    filter = ActiveSupport::ParameterFilter.new(Rails.application.config.filter_parameters)
    logged = names.reject { |name| filter.filter(name => "typed")[name] == "[FILTERED]" }
    assert_empty logged - NOT_TYPED, "Add these to config/initializers/filter_parameter_logging.rb"
  end

  test "saving a project, restoring it and sharing it" do
    log = logged do
      post "/api/v1/projects", params: typed_project.to_json, headers: headers_for(@student)
      assert_response :created
      url = "/api/v1/projects/#{response.parsed_body.dig("project", "id")}"
      patch url, params: typed_project.merge(lock_version: 0).to_json, headers: headers_for(@student)
      assert_response :success
      post "#{url}/checkpoints", params: { title: "Typed checkpoint" }.to_json, headers: headers_for(@student)
      assert_response :created
      post "#{url}/checkpoints/#{response.parsed_body.dig("checkpoint", "id")}/restore", params: "{}", headers: headers_for(@student)
      assert_response :success
      post "#{url}/duplicate", params: "{}", headers: headers_for(@student)
      assert_response :created
      post "/api/v1/shares", params: typed_project.to_json, headers: { "Content-Type" => "application/json" }
      assert_response :created
      post "/api/v1/projects", params: typed_project.merge(kind: "other", files: []).to_json, headers: headers_for(@student)
      assert_response :unprocessable_entity
      delete url, headers: headers_for(@student)
      assert_response :success
    end

    assert_nothing_typed log
  end

  # The detailed level writes a request that can't be read as it is, so this one has the live server's level.
  test "a save that arrives cut off" do
    log = logged(level: :info) do
      as_in_production do
        post "/api/v1/projects", params: typed_project.to_json.chop.chop, headers: headers_for(@student)
        assert_response :bad_request
      end
    end

    assert_nothing_typed log
  end

  test "a save with something other than a project in it" do
    log = logged(level: :info) do
      as_in_production do
        post "/api/v1/projects", params: "{\"title\": typed words}", headers: headers_for(@student)
        assert_response :bad_request
      end
    end

    assert_nothing_typed log
  end

  test "feedback on a project" do
    project = @student.projects.create!(
      organization: @organization, title: "Lab", kind: "ruby",
      project_files: [ ProjectFile.new(path: "main.rb", language: "ruby", content: "1") ]
    )
    log = logged do
      post "/api/v1/projects/#{project.id}/comments",
        params: { body: "Typed feedback", file_path: "main.rb", line_number: 1 }.to_json, headers: headers_for(@teacher)
      assert_response :created
      patch "/api/v1/projects/#{project.id}/comments/#{response.parsed_body.dig("comment", "id")}/resolve", params: "{}", headers: headers_for(@teacher)
      assert_response :success
      get "/api/v1/projects/#{project.id}/comments", headers: headers_for(@student)
      assert_response :success
    end

    assert_nothing_typed log
  end

  test "a class and its invitations" do
<<<<<<< HEAD
    sent = []
    log = with_mail(->(messages) { sent.concat(messages); { data: messages.map { { "id" => "typed-nothing" } } } }) { logged { invite_people } }

    assert_equal 4, sent.size
    assert_nothing_typed log
    assert_no_match(/#invite=/, log)
  end

  test "invitations that the email service refuses, address by address or all at once, or never answers" do
    refused = ->(messages) { { data: [], errors: messages.each_with_index.map { |message, index| { "index" => index, "message" => "#{message[:to]} is not allowed" } } } }
    all_refused = ->(messages) { raise Resend::Error::InvalidRequestError, "#{messages.first[:to]} is not allowed" }
    no_answer = ->(messages) { raise Net::ReadTimeout, messages.first[:text] }

    [ refused, all_refused, no_answer ].each do |answer|
      log = with_mail(answer) { logged { invite_people } }

      assert_match(/invitation \d+/, log)
=======
    sent = nil
    with_mail(->(payload) { sent = payload; { "id" => "typed-nothing" } }) do
      log = logged do
        post "/api/v1/organizations", params: { name: "Typed class", school_year: "Typed term" }.to_json, headers: headers_for(@teacher, admin: true)
        assert_response :created
        patch "/api/v1/organizations/#{@organization.id}", params: { name: "Typed class again", school_year: "Typed again" }.to_json, headers: headers_for(@teacher)
        assert_response :success
        perform_enqueued_jobs do
          post "/api/v1/organizations/#{@organization.id}/invite",
            params: { email: "nina.typed@example.test", role: "student" }.to_json, headers: headers_for(@teacher)
          assert_response :created
          post "/api/v1/organizations/#{@organization.id}/bulk_invite",
            params: { emails: "kiko.typed@example.test, dua.typed@example.test" }.to_json, headers: headers_for(@teacher)
          assert_response :success
          post "/api/v1/organizations/#{@organization.id}/invitations/#{response.parsed_body.dig("invitations", 0, "id")}/resend", params: "{}", headers: headers_for(@teacher)
          assert_response :success
        end
        get "/api/v1/organizations/#{@organization.id}/export", headers: headers_for(@teacher)
        assert_response :success
      end

      assert sent, "no invitation was sent"
>>>>>>> origin/main
      assert_nothing_typed log
      assert_no_match(/#invite=/, log)
    end
  end

  private

<<<<<<< HEAD
  def invite_people
    post "/api/v1/organizations", params: { name: "Typed class", school_year: "Typed term" }.to_json, headers: headers_for(@teacher, admin: true)
    assert_response :created
    url = "/api/v1/organizations/#{@organization.id}"
    patch url, params: { name: "Typed class again", school_year: "Typed again" }.to_json, headers: headers_for(@teacher)
    assert_response :success
    post "#{url}/invite", params: { email: "nina.typed@example.test", role: "student" }.to_json, headers: headers_for(@teacher)
    assert_response :created
    post "#{url}/bulk_invite", params: { emails: "kiko.typed@example.test, dua.typed@example.test" }.to_json, headers: headers_for(@teacher)
    assert_response :created
    post "#{url}/invitations/#{response.parsed_body.dig("invitations", 0, "id")}/resend", params: "{}", headers: headers_for(@teacher)
    assert_response :success
    get "#{url}/export", headers: headers_for(@teacher)
    assert_response :success
  end

=======
>>>>>>> origin/main
  def typed_project
    {
      title: "Typed title", kind: "ruby", visibility: "private", entry_path: "typed_file.rb",
      files: [ { path: "typed_file.rb", language: "ruby", content: "puts 'typed code'", position: 0 } ]
    }
  end

  def assert_nothing_typed(log)
    found = log.lines.grep(/typed/i).grep_v(/typed-nothing/).map { |line| line.strip.first(400) }
    assert_empty found.uniq, "The log has something a person typed"
  end

  def logged(level: :debug)
    lines = StringIO.new
    logger = ActiveSupport::Logger.new(lines, level: level)
    Rails.logger.broadcast_to(logger)
    yield
    assert_match(/Started/, lines.string)
    lines.string
  ensure
    Rails.logger.stop_broadcasting_to(logger)
  end

  # Without the page of details that a developer gets for an error.
  def as_in_production
    config = Rails.application.env_config
    before = config["action_dispatch.show_detailed_exceptions"]
    config["action_dispatch.show_detailed_exceptions"] = false
    yield
  ensure
    config["action_dispatch.show_detailed_exceptions"] = before
  end

  def with_mail(answer)
    before = ENV.to_h.slice("RESEND_API_KEY", "RESEND_FROM_EMAIL", "FRONTEND_URL")
    ENV.update("RESEND_API_KEY" => "re_test_key", "RESEND_FROM_EMAIL" => "noreply@example.test", "FRONTEND_URL" => "https://hafa.example.test")
<<<<<<< HEAD
    original = Resend::Batch.method(:send)
    Resend::Batch.define_singleton_method(:send) { |messages, **| answer.call(messages) }
    yield
  ensure
    Resend::Batch.define_singleton_method(:send, original)
=======
    original = Resend::Emails.method(:send)
    Resend::Emails.define_singleton_method(:send) { |payload| answer.call(payload) }
    yield
  ensure
    Resend::Emails.define_singleton_method(:send, original)
>>>>>>> origin/main
    %w[RESEND_API_KEY RESEND_FROM_EMAIL FRONTEND_URL].each { |key| ENV[key] = before[key] }
  end

  def create_user(name, email)
    User.create!(clerk_id: "test_clerk_#{name.downcase}", email: email, first_name: "#{name} Typed", last_name: "User")
  end

  def headers_for(user, admin: false)
    user.update!(role: :admin) if admin
    { "Authorization" => "Bearer test_token_#{user.id}", "Content-Type" => "application/json" }
  end
end
