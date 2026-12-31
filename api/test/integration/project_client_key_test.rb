require "test_helper"

# A browser that got no answer to a new project asks again with the same key.
class ProjectClientKeyTest < ActionDispatch::IntegrationTest
  # Two requests at once need a connection each, so these rows are really written.
  self.use_transactional_tests = false

  setup do
    @users = 2.times.map { |number| User.create!(clerk_id: "client-key-#{number}-#{SecureRandom.hex(4)}", email: "client-key-#{number}-#{SecureRandom.hex(4)}@example.com") }
    Rails.cache.clear
  end

  teardown do
    AuditEvent.where(actor_id: @users).delete_all
    @users.each(&:destroy!)
  end

  test "a create with a known key returns the project it made, with its current text and version" do
    first = create(key: "draft-1", content: "puts 1")
    assert_response :created

    patch "/api/v1/projects/#{first["id"]}", params: body(content: "puts 2").merge(lock_version: 0).to_json, headers: headers
    assert_response :success

    again = create(key: "draft-1", content: "puts 3")
    assert_response :ok
    assert_equal first["id"], again["id"]
    assert_equal "puts 2", again.dig("files", 0, "content")
    assert_equal 1, again["lock_version"]
    assert_equal 1, @users.first.projects.count
    assert_equal 1, AuditEvent.where(actor: @users.first, action: "project.created").count
  end

  test "another key, or none, makes another project" do
    [ "draft-1", "draft-2", nil, nil, "", [ "draft-1" ], "x" * 65 ].each do |key|
      create(key: key)
      assert_response :created
    end
    assert_equal 7, @users.first.projects.count
  end

  test "a key says nothing about another person's project" do
    mine = create(key: "draft-1", content: "puts 'private'")
    theirs = create(key: "draft-1", content: "puts 'mine'", user: @users.second)

    assert_response :created
    assert_not_equal mine["id"], theirs["id"]
    assert_equal "puts 'mine'", theirs.dig("files", 0, "content")
  end

  test "a deleted project does not come back through its key" do
    first = create(key: "draft-1")
    delete "/api/v1/projects/#{first["id"]}", headers: headers

    assert_not_equal first["id"], create(key: "draft-1")["id"]
    assert_response :created
  end

  test "a project that was archived meanwhile comes back as it is" do
    first = create(key: "draft-1")
    patch "/api/v1/projects/#{first["id"]}/archive", headers: headers

    assert_predicate create(key: "draft-1")["archived_at"], :present?
    assert_response :ok
  end

  test "creates that arrive together make one project" do
    answers = together(6) { |session| session.post "/api/v1/projects", params: body(key: "draft-1").to_json, headers: headers }

    assert_equal [ 200, 201 ], answers.map(&:first).uniq.sort
    assert_equal 1, answers.map(&:last).uniq.length
    assert_equal 1, @users.first.projects.count
    assert_equal 1, ProjectFile.where(project: @users.first.projects).count
  end

  test "a duplicate asked for again with its key is the same copy" do
    source = create(key: "draft-1")
    ask = ->(session, key) { session.post "/api/v1/projects/#{source["id"]}/duplicate", params: { organization_id: nil, client_key: key }.to_json, headers: headers }

    answers = together(4) { |session| ask.call(session, "copy-1") }
    assert_equal 1, answers.map(&:last).uniq.length
    assert_equal [ 200, 201 ], answers.map(&:first).uniq.sort

    ask.call(self, "copy-2")
    assert_response :created
    ask.call(self, nil)
    assert_response :created
    assert_equal 4, @users.first.projects.count
    assert_equal 3, AuditEvent.where(actor: @users.first, action: "project.duplicated").count
  end

  private

  def headers(user = @users.first)
    { "Authorization" => "Bearer test_token_#{user.id}", "Content-Type" => "application/json" }
  end

  def body(key: nil, content: "puts 'hafa'")
    { title: "Loops", kind: "ruby", entry_path: "main.rb", client_key: key, files: [ { path: "main.rb", language: "ruby", content: content } ] }.compact
  end

  def create(key:, content: "puts 'hafa'", user: @users.first)
    post "/api/v1/projects", params: body(key: key, content: content).to_json, headers: headers(user)
    response.parsed_body["project"]
  end

  # Starts all requests at the same moment.
  def together(count)
    waiting = Concurrent::CyclicBarrier.new(count)
    count.times.map do
      Thread.new do
        session = open_session
        waiting.wait(5)
        yield session
        [ session.response.status, session.response.parsed_body.dig("project", "id") ]
      end
    end.map(&:value)
  end
end
