require "test_helper"

# Whose share links are counted: the address that `request.remote_ip` gives behind Cloudflare and Render.
class VisitorAddressTest < ActionDispatch::IntegrationTest
  EDGE = "172.64.10.20"
  EDGE_V6 = "2606:4700::1111"
  RENDER = "10.20.30.40"

  {
    "a visitor" => [ "203.0.113.7, #{EDGE}", "203.0.113.7" ],
    "a visitor with an IPv6 address" => [ "2001:db8::7, #{EDGE_V6}", "2001:db8::7" ],
    "a visitor with one more private hop" => [ "203.0.113.7, #{EDGE}, 10.1.2.3", "203.0.113.7" ],
    "a visitor who puts a made-up address in front" => [ "198.51.100.1, 203.0.113.7, #{EDGE}", "203.0.113.7" ],
    "a visitor who names Cloudflare and private addresses in front" => [ "#{EDGE}, 10.9.9.9, 203.0.113.7, #{EDGE}", "203.0.113.7" ],
    "a request without the header" => [ nil, RENDER ]
  }.each do |who, (forwarded, counted)|
    test "#{who} is counted by the right address" do
      share_link(forwarded)

      assert_response :created
      assert_equal [ "share-create:#{counted}" ], counted_keys
    end
  end

  test "two visitors behind one Cloudflare address have counts of their own" do
    share_link("203.0.113.7, #{EDGE}")
    ApiRateLimit.find_by!(key: "share-create:203.0.113.7").update!(request_count: 300)

    share_link("203.0.113.7, #{EDGE}")
    assert_response :too_many_requests
    share_link("203.0.113.8, #{EDGE}")
    assert_response :created
  end

  test "the private addresses that Rails trusts by itself are still trusted" do
    assert_empty ActionDispatch::RemoteIp::TRUSTED_PROXIES - Rails.application.config.action_dispatch.trusted_proxies
  end

  private

  def share_link(forwarded)
    post "/api/v1/shares", env: { "REMOTE_ADDR" => RENDER }, headers: { "Content-Type" => "application/json", "X-Forwarded-For" => forwarded }.compact, params: {
      title: "Shared Ruby", kind: "ruby", files: [ { path: "main.rb", language: "ruby", content: "puts 'hafa'" } ]
    }.to_json
  end

  def counted_keys = ApiRateLimit.where("key LIKE 'share-create:%'").pluck(:key)
end
