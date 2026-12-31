require "test_helper"

# Verifies real RS256 tokens against a real key set, so a jwt upgrade cannot quietly change sign-in.
class ClerkAuthTest < ActiveSupport::TestCase
  ISSUER = "https://clerk.example.com"

  setup do
    @key = OpenSSL::PKey::RSA.generate(2048)
    # Clerk's key set arrives as parsed JSON, with string keys.
    @jwks = JSON.parse({ keys: [ JWT::JWK.new(@key, kid: "key-1", use: "sig", alg: "RS256").export ] }.to_json)
    @env_before = ENV.to_h.slice("CLERK_ISSUER", "CLERK_AUDIENCE")
    ENV["CLERK_ISSUER"] = ISSUER
    ENV.delete("CLERK_AUDIENCE")
    @cache_before = Rails.cache
    Rails.cache = ActiveSupport::Cache::MemoryStore.new
    Rails.cache.write(ClerkAuth::JWKS_CACHE_KEY, @jwks)
  end

  teardown do
    %w[CLERK_ISSUER CLERK_AUDIENCE].each { |name| ENV[name] = @env_before[name] }
    Rails.cache = @cache_before
  end

  test "accepts a current token signed by the issuer's key" do
    assert_equal "user_1", verify(token)["sub"]
  end

  test "rejects expired, wrongly issued, forged, and unsigned tokens" do
    assert_nil verify(token(exp: 1.minute.ago.to_i))
    assert_nil verify(token(iss: "https://someone-else.example.com"))
    assert_nil verify(token(key: OpenSSL::PKey::RSA.generate(2048)))
    assert_nil verify(JWT.encode(claims, nil, "none"))
    assert_nil verify("not-a-token")
  end

  test "rejects the right key used with another algorithm" do
    assert_nil verify(token(algorithm: "RS512"))
  end

  # The limits for sending email hold for every HTTParty request that doesn't name its own.
  test "asks Clerk with limits of five seconds" do
    limits = []
    connect = HTTParty::ConnectionAdapter.method(:call)
    HTTParty::ConnectionAdapter.define_singleton_method(:call) do |uri, options|
      connect.call(uri, options).then { |connection| limits << [ connection.open_timeout, connection.read_timeout ] }
      raise Net::OpenTimeout
    end
    key_before = ENV["CLERK_SECRET_KEY"]
    ENV["CLERK_SECRET_KEY"] = "test-only"
    Rails.cache.clear
    ClerkAuth.send(:fetch_jwks)
    ApplicationController.new.send(:fetch_clerk_profile, "user_1")

    assert_equal [ [ 5, 5 ], [ 5, 5 ] ], limits
  ensure
    HTTParty::ConnectionAdapter.define_singleton_method(:call, connect)
    ENV["CLERK_SECRET_KEY"] = key_before
  end

  private

  def claims(**changes)
    { sub: "user_1", iss: ISSUER, exp: 5.minutes.from_now.to_i }.merge(changes)
  end

  def token(key: @key, algorithm: "RS256", **changes)
    JWT.encode(claims(**changes), key, algorithm, { kid: "key-1" })
  end

  def verify(token)
    ClerkAuth.verify(token)
  end
end
