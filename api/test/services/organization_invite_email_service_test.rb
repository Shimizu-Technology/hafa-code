require "test_helper"
require "socket"

class OrganizationInviteEmailServiceTest < ActiveSupport::TestCase
  setup do
    @previous = ENV.to_h.slice("RESEND_API_KEY", "RESEND_FROM_EMAIL", "MAILER_FROM_EMAIL", "MAILER_REPLY_TO_EMAIL")
    ENV.update("RESEND_API_KEY" => "re_test_key", "RESEND_FROM_EMAIL" => "noreply@shimizu-technology.com", "MAILER_FROM_EMAIL" => nil, "MAILER_REPLY_TO_EMAIL" => nil)
    @batch_send = Resend::Batch.method(:send)
    @requests = []

    owner = User.create!(clerk_id: "invite-owner", email: "invite-owner@example.com", first_name: "Invite", last_name: "Owner")
    @organization = Organization.create!(name: "Invite School", created_by: owner)
    @first, @second = %w[first second].map do |name|
      @organization.organization_invitations.create!(invited_by: owner, email: "#{name}@example.com", role: :student)
    end
  end

  teardown do
    Resend::Batch.define_singleton_method(:send, @batch_send)
    %w[RESEND_API_KEY RESEND_FROM_EMAIL MAILER_FROM_EMAIL MAILER_REPLY_TO_EMAIL].each { |key| ENV[key] = @previous[key] }
  end

  test "sends a whole class in one request, each with its own link" do
    answer { { data: [ { "id" => "one" }, { "id" => "two" } ] } }
    deliver @first, @second

    messages = @requests.sole.fetch(:messages)
    assert_equal %w[first@example.com second@example.com], messages.map { |message| message.fetch(:to) }
    assert_equal %w[noreply@shimizu-technology.com], messages.map { |message| message.fetch(:from) }.uniq
    assert_equal %w[support@shimizu-technology.com], messages.map { |message| message.fetch(:reply_to) }.uniq
    assert_includes messages.last.fetch(:text), link(@second)
    assert_not_includes messages.last.fetch(:text), link(@first)
    assert_equal [ %w[sent one], %w[sent two] ], [ @first, @second ].map { |invitation| [ invitation.reload.delivery_status, invitation.provider_message_id ] }
    assert_equal 1, @first.send_attempts
    assert_not_nil @first.last_sent_at
    assert_nil @first.delivery_error
  end

  test "replies go to the address that is set" do
    ENV["MAILER_REPLY_TO_EMAIL"] = "classroom-help@example.test"
    answer { { data: [ { "id" => "one" } ] } }
    deliver @first

    assert_equal "classroom-help@example.test", @requests.sole.fetch(:messages).sole.fetch(:reply_to)
  end

  test "one refused address leaves the others sent" do
    answer { { data: [ { "id" => "two" } ], errors: [ { "index" => 0, "message" => "Invalid `to` field." } ] } }
    deliver @first, @second

    assert_equal "failed", @first.reload.delivery_status
    assert_equal OrganizationInviteEmailService::NOT_SENT, @first.delivery_error
    assert_equal %w[sent two], [ @second.reload.delivery_status, @second.provider_message_id ]
  end

  test "says that an email was not sent when the service refuses it or can't be reached" do
    [ Resend::Error::InvalidRequestError.new("first@example.com is not allowed"), Resend::Error.new("domain", 403), Resend::Error::RateLimitExceededError.new("slow down", 429), Errno::ECONNREFUSED.new, SocketError.new, Net::OpenTimeout.new ].each do |error|
      answer { raise error }
      deliver @first

      assert_equal [ "failed", OrganizationInviteEmailService::NOT_SENT ], [ @first.reload.delivery_status, @first.delivery_error ], error.class.name
    end
  end

  test "says that it can't tell when no clear answer comes, and a second try can't send twice" do
    [
      Resend::Error::InternalServerError.new("unexpected"), *[ 408, 409, 502, 503, 504, nil ].map { |code| Resend::Error.new("no", code) },
      Net::ReadTimeout.new, Errno::ECONNRESET.new, EOFError.new, Net::HTTPBadResponse.new, Net::ProtocolError.new, Zlib::DataError.new
    ].each do |error|
      answer { raise error }
      deliver @first

      assert_equal [ "unknown", OrganizationInviteEmailService::NOT_SURE ], [ @first.reload.delivery_status, @first.delivery_error ], error.class.name
    end
    assert_equal 1, keys.uniq.size, "The service sees a repeat by its key"

    answer { { data: [ { "id" => "one" } ] } }
    2.times { deliver @first }
    assert_equal 2, keys.uniq.size, "After a clear answer, Resend is a new email"

    @first.renew!(invited_by: @first.invited_by, role: "student")
    deliver @first
    assert_equal 3, keys.uniq.size, "A new link is a new email"
  end

  test "an email counts as sent only when each one has an ID of its own" do
    one, two = { "id" => "one" }, { "id" => "two" }
    [
      {}, { data: nil }, { data: [] }, { data: [ one ] }, { data: [ one, {} ] }, { data: [ one, one ] }, { data: { "id" => "one" } }, { data: [ one, two, { "id" => "three" } ] },
      { data: [ one, two ], errors: [ { "index" => 0 } ] }, { data: [ one ], errors: [ { "message" => "no index" } ] }, { data: [ one ], errors: [ { "index" => 2 } ] },
      { data: [ one ], errors: [ { "index" => "0" } ] }, { data: [], errors: [ { "index" => 0 }, { "index" => 0 } ] }, { data: [ one ], errors: "no" }
    ].each do |unclear|
      answer { unclear }
      deliver @first, @second

      assert_equal %w[unknown unknown], [ @first, @second ].map { |invitation| invitation.reload.delivery_status }, unclear.inspect
      assert_nil @first.provider_message_id
    end
    assert_match(/could send it twice/, @first.delivery_error)
  end

  test "an answer about an old link is not saved on the new one" do
    old_link = link(@first)
    answer do
      OrganizationInvitation.find(@first.id).renew!(invited_by: @first.invited_by, role: "student")
      { data: [ { "id" => "one" } ] }
    end

    assert_equal [ @first ], deliver(@first)
    assert_equal "pending", @first.delivery_status, "The new link was not in that email"
    assert_equal [ "pending", nil, 0 ], OrganizationInvitation.find(@first.id).then { |saved| [ saved.delivery_status, saved.provider_message_id, saved.send_attempts ] }
    assert_not_equal old_link, link(@first)
  end

  test "an invitation that was accepted or revoked meanwhile stays that way" do
    answer do
      OrganizationInvitation.find(@first.id).update!(accepted_at: Time.current)
      OrganizationInvitation.find(@second.id).destroy!
      { data: [ { "id" => "one" }, { "id" => "two" } ] }
    end

    assert_equal [ @first ], deliver(@first, @second)
    assert @first.accepted?
    assert_equal "pending", @first.delivery_status
  end

  test "says what became of an email also when that can't be saved" do
    answer { { data: [ { "id" => "one" } ] } }
    OrganizationInvitation.define_singleton_method(:where) { |*| raise ActiveRecord::ConnectionNotEstablished }

    assert_equal [ @first ], deliver(@first)
    assert_equal "sent", @first.delivery_status
  ensure
    OrganizationInvitation.singleton_class.remove_method(:where)
  end

  # These two go through the real library, to a stand-in for the service on this computer.
  test "a real answer is read right" do
    body = { data: [ { id: "two" } ], errors: [ { index: 0, message: "Invalid `to` field." } ] }.to_json
    asked = nil
    with_service(->(client) {
      asked = client.readpartial(1_000_000)
      client.write "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: #{body.bytesize}\r\nConnection: close\r\n\r\n#{body}"
    }) { deliver @first, @second }

    assert_match(/\APOST \/emails\/batch /, asked)
    assert_match(/^Idempotency-Key: \h{64}\r$/i, asked)
    assert_equal "failed", @first.reload.delivery_status
    assert_equal %w[sent two], [ @second.reload.delivery_status, @second.provider_message_id ]
  end

  test "a service that never answers is given up on" do
    limits = HTTParty::Basement.default_options.slice(:open_timeout, :read_timeout)
    assert_equal({ open_timeout: 3, read_timeout: 8 }, limits)
    HTTParty::Basement.read_timeout 0.1
    with_service(->(_client) { sleep 1 }) { deliver @first }

    assert_equal "unknown", @first.reload.delivery_status
  ensure
    HTTParty::Basement.read_timeout 8
  end

  test "sends nothing without a key or a sender" do
    answer { flunk "Nothing should be sent" }
    %w[RESEND_API_KEY RESEND_FROM_EMAIL].each do |key|
      value = ENV.delete(key)
      deliver @first
      ENV[key] = value
    end

    assert_equal "pending", @first.reload.delivery_status
  end

  private

  def deliver(*invitations)
    OrganizationInviteEmailService.deliver(invitations.index_with { |invitation| link(invitation) })
  end

  def with_service(answer)
    server = TCPServer.new("127.0.0.1", 0)
    thread = Thread.new { client = server.accept; answer.call(client); client.close }
    base_url = Resend::Request::BASE_URL
    silence_warnings { Resend::Request.const_set(:BASE_URL, "http://127.0.0.1:#{server.addr[1]}/") }
    Resend.api_key ||= "re_test_key"
    yield
  ensure
    silence_warnings { Resend::Request.const_set(:BASE_URL, base_url) }
    thread&.kill
    server&.close
  end

  def link(invitation)
    "https://code.shimizu-technology.com/#invite=#{invitation.token}"
  end

  def keys
    @requests.map { |request| request.dig(:options, :idempotency_key) }
  end

  def answer(&block)
    requests = @requests
    Resend::Batch.define_singleton_method(:send) do |messages, options: {}|
      requests << { messages: messages, options: options }
      block.call
    end
  end
end
