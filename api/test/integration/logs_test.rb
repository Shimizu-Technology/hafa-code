require "test_helper"
require "prism"

# Whoever can read the server's log must not find what a person typed there. Every line counts, also the
# database lines that only a more detailed log level writes.
class LogsTest < ActionDispatch::IntegrationTest
  # Everything a request can carry that nobody types: numbers, choices from a list the server checks, and `files`,
  # whose own fields are checked one by one.
  NOT_TYPED = %w[
    id invitation_id membership_id organization_id project_id student_id
    files kind language line_number lock_version owned_only page per_page position resolved role visibility
  ].freeze
  # Where Rails hands over what a request carries.
  REQUEST_FIELDS = %i[params query_parameters request_parameters GET POST to_unsafe_h].freeze

  setup do
    @teacher = create_user("Tala", "tala.typed@example.test")
    @student = create_user("Saina", "saina.typed@example.test")
    @organization = Organization.create!(name: "Period One", created_by: @teacher)
    @organization.organization_memberships.create!(user: @teacher, role: :owner)
    @organization.organization_memberships.create!(user: @student, role: :student)
  end

  test "every field a request can carry is left out, or is on the list of fields nobody types" do
    names = Dir[Rails.root.join("app/controllers/**/*.rb")].flat_map { |file| fields_read(File.read(file)) }.uniq

    assert_empty %w[title content body school_year page] - names
    filter = ActiveSupport::ParameterFilter.new(Rails.application.config.filter_parameters)
    logged = names.reject { |name| filter.filter(name => "typed")[name] == "[FILTERED]" }
    assert_empty logged - NOT_TYPED, "Add these to config/initializers/filter_parameter_logging.rb"
  end

  test "the check above sees every way to read a field, and stops at what it can't read" do
    [
      "params[:secret]", "params.dig(:a, 'secret')", "params.permit(:kind, secret: [])", "params.permit(a: { secret: [ :kind ] })",
      "params.expect(secret: [ :kind ])", "params.expect!(a: [ :secret ])", "params.permit(:kind, *%i[secret])", "params.permit(\n:kind,\n:secret\n)",
      "def item = params.permit(:secret)", "params[:kind] && params.values_at(:secret)", "file.to_unsafe_h[:secret]",
      "request.query_parameters[:secret]", "request.POST['secret']", "positive_integer_param(:secret)",
      "item = params.require(:a)\nitem.fetch(:secret)", "item = ActionController::Parameters.new(file.to_unsafe_h).permit(:a)\nitem[:secret]",
      "params[:files].each { |file| file[:secret] }"
    ].each { |code| assert_includes fields_read(code), "secret", code }

    [ "params[name]", "params.permit(*FIELDS)", "Project.new(params)", "params.each { |key, value| key }", "request.raw_post", "request.query_string" ].each do |code|
      assert_raises(Minitest::Assertion, code) { fields_read(code) }
    end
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
      assert_nothing_typed log
      assert_no_match(/#invite=/, log)
    end
  end

  private

  # The names of the fields that some controller code reads from a request.
  def fields_read(code)
    nodes = all_nodes(Prism.parse(code).value)
    # These compare a value and read nothing.
    calls = nodes.grep(Prism::CallNode).reject { |call| %i[== != in? respond_to?].include?(call.name) }
    # A helper such as positive_integer_param(:page) reads the field it is given, so its callers are checked instead.
    inside_helpers = nodes.grep(Prism::DefNode).select { |node| node.name.end_with?("_param") }.flat_map { |node| all_nodes(node) }
    unread = calls.select { |call| REQUEST_FIELDS.include?(call.name) || %i[raw_post query_string].include?(call.name) } - inside_helpers

    held = []
    loop do
      before = held.size
      held |= nodes.grep(Prism::LocalVariableWriteNode).select { |node| from_request?(node.value, held) }.map(&:name)
      held |= calls.select { |call| from_request?(call, held) && call.block.is_a?(Prism::BlockNode) }.flat_map { |call| all_nodes(call.block.parameters).grep(Prism::RequiredParameterNode).map(&:name) }
      break if held.size == before
    end

    names = (calls - inside_helpers).select { |call| call.name.end_with?("_param") || from_request?(call.receiver, held) }.flat_map do |call|
      given = all_nodes(call.arguments)
      found = given.grep(Prism::SymbolNode).map(&:unescaped) + given.grep(Prism::StringNode).map(&:unescaped)
      unread.delete(call.receiver) if found.any? && given.grep(Prism::ConstantReadNode).empty?
      # The fields of a file: Parameters.new(file.to_unsafe_h).permit(...)
      all_nodes(call.receiver).each { |node| unread.delete(node) } if found.any? && call.name == :permit
      found.grep(/\A\w+\z/)
    end
    assert_empty unread.map(&:slice), "Can't tell which fields this reads"
    names
  end

  def from_request?(node, held)
    case node
    when Prism::CallNode then REQUEST_FIELDS.include?(node.name) || from_request?(node.receiver, held)
    when Prism::ConstantPathNode then node.name == :Parameters
    when Prism::LocalVariableReadNode then held.include?(node.name)
    end
  end

  def all_nodes(node) = node ? [ node, *node.compact_child_nodes.flat_map { |child| all_nodes(child) } ] : []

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
    original = Resend::Batch.method(:send)
    Resend::Batch.define_singleton_method(:send) { |messages, **| answer.call(messages) }
    yield
  ensure
    Resend::Batch.define_singleton_method(:send, original)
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
