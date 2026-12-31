require "test_helper"

# What a teacher is told about each invitation is what became of its email.
class InvitationEmailTest < ActionDispatch::IntegrationTest
  setup do
    @teacher = User.create!(clerk_id: "invitation-teacher", email: "invitation-teacher@example.test", first_name: "Tala", last_name: "User")
    @organization = Organization.create!(name: "Period One", created_by: @teacher)
    @organization.organization_memberships.create!(user: @teacher, role: :owner)
    @before = ENV.to_h.slice("RESEND_API_KEY", "RESEND_FROM_EMAIL", "FRONTEND_URL")
    ENV.update("RESEND_API_KEY" => "re_test_key", "RESEND_FROM_EMAIL" => "noreply@example.test", "FRONTEND_URL" => "https://hafa.example.test")
    @batch_send = Resend::Batch.method(:send)
  end

  teardown do
    Resend::Batch.define_singleton_method(:send, @batch_send)
    %w[RESEND_API_KEY RESEND_FROM_EMAIL FRONTEND_URL].each { |key| ENV[key] = @before[key] }
  end

  test "a whole class is told apart: sent, refused and wrong addresses" do
    answer { |messages| { data: [ { "id" => "one" } ], errors: [ { "index" => 1, "message" => "no" } ] } }
    ask :post, "bulk_invite", emails: "ana@example.test ben@example.test not-an-address"

    assert_response :multi_status
    invitations = response.parsed_body.fetch("invitations")
    assert_equal [ [ "ana@example.test", "sent", true ], [ "ben@example.test", "failed", false ] ], invitations.map { |invitation| invitation.values_at("email", "delivery_status", "email_queued") }
    assert_match(/#invite=/, invitations.last.fetch("invitation_url"))
    assert_equal [ "not-an-address" ], response.parsed_body.fetch("errors").pluck("email")
    assert_equal %w[sent failed], AuditEvent.where(action: "organization.invitation.created").order(:id).map { |event| event.metadata["delivery_status"] }
  end

  test "an email without a clear answer can be tried again" do
    answer { raise Net::ReadTimeout }
    ask :post, "invite", email: "ana@example.test", role: "student"
    assert_response :created
    assert_equal "unknown", response.parsed_body.dig("invitation", "delivery_status")

    answer { { data: [ { "id" => "one" } ] } }
    ask :post, "invitations/#{response.parsed_body.dig("invitation", "id")}/resend"
    assert_response :success
    assert_equal "sent", response.parsed_body.dig("invitation", "delivery_status")
    assert_nil response.parsed_body.dig("invitation", "delivery_error")
  end

  test "without a key for email, the page can tell before anyone is invited, and the link works" do
    ENV.delete("RESEND_API_KEY")
    answer { flunk "Nothing should be sent" }
    ask :get, "invitations"
    assert_equal false, response.parsed_body.fetch("email_available")

    ask :post, "invite", email: "ana@example.test", role: "student"
    assert_response :created
    assert_equal [ "pending", false ], response.parsed_body.fetch("invitation").values_at("delivery_status", "email_queued")
    token = response.parsed_body.dig("invitation", "invitation_url")[/#invite=(.+)/, 1]
    get "/api/v1/invitations/#{token}"
    assert_response :success

    ENV["RESEND_API_KEY"] = "re_test_key"
    ask :get, "invitations"
    assert_equal true, response.parsed_body.fetch("email_available")
  end

  private

  def ask(method, path, **params)
    headers = { "Authorization" => "Bearer test_token_#{@teacher.id}", "Content-Type" => "application/json" }
    send(method, "/api/v1/organizations/#{@organization.id}/#{path}", params: (params.to_json if method == :post), headers: headers)
  end

  def answer(&block)
    Resend::Batch.define_singleton_method(:send) { |messages, **| block.call(messages) }
  end
end
