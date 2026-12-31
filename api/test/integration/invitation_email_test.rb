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

  test "a link that was renewed while its email was sent comes back as it is now" do
    answer do
      OrganizationInvitation.sole.renew!(invited_by: @teacher, role: "student")
      { data: [ { "id" => "one" } ] }
    end
    ask :post, "invite", email: "ana@example.test", role: "student"

    assert_response :created
    invitation = response.parsed_body.fetch("invitation")
    assert_equal "pending", invitation.fetch("delivery_status")
    assert_equal OrganizationInvitation.sole.token, invitation.fetch("invitation_url")[/#invite=(.+)/, 1]
  end

  test "an invitation that was revoked while its email was sent has no link to hand out" do
    revoked = -> { OrganizationInvitation.find_by!(email: "ana@example.test").destroy!; { data: [ { "id" => "one" }, { "id" => "two" } ] } }
    answer { revoked.call.merge(data: [ { "id" => "one" } ]) }
    ask :post, "invite", email: "ana@example.test", role: "student"
    assert_response :unprocessable_entity
    assert_equal [ "Invitation is no longer pending" ], response.parsed_body.fetch("errors")

    answer { revoked.call }
    ask :post, "bulk_invite", emails: "ana@example.test ben@example.test"
    assert_response :multi_status
    assert_equal [ [ "ben@example.test", "sent" ] ], response.parsed_body.fetch("invitations").map { |invitation| invitation.values_at("email", "delivery_status") }
    assert_equal [ { "email" => "ana@example.test", "errors" => [ "Invitation is no longer pending" ] } ], response.parsed_body.fetch("errors")
  end

  test "a failure after the email went out does not say that nothing was sent" do
    answer { |messages| { data: messages.each_index.map { |index| { "id" => index.to_s } } } }
    create = AuditEvent.method(:create!)
    AuditEvent.define_singleton_method(:create!) { |*| raise ActiveRecord::ConnectionNotEstablished }
    ask :post, "invite", email: "ana@example.test", role: "student"
    assert_response :created
    assert_equal "sent", response.parsed_body.dig("invitation", "delivery_status")
    ask :post, "invitations/#{response.parsed_body.dig("invitation", "id")}/resend"
    assert_response :success
    ask :post, "bulk_invite", emails: "ben@example.test cat@example.test"
    assert_response :created
    assert_equal %w[sent sent], response.parsed_body.fetch("invitations").pluck("delivery_status")
  ensure
    AuditEvent.define_singleton_method(:create!, create)
  end

  test "the list holds the largest class that can be invited at once" do
    ENV.delete("RESEND_API_KEY")
    ask :post, "bulk_invite", emails: Array.new(100) { |index| "student#{index}@example.test" }.join(" ")
    assert_response :created
    ask :get, "invitations"
    assert_equal 100, response.parsed_body.fetch("invitations").size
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
