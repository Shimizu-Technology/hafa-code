require "test_helper"

# Verifies real RS256 tokens against a real key set, so a jwt upgrade cannot quietly change sign-in.
class ClerkAuthTest < ActiveSupport::TestCase
  ISSUER = "https://clerk.example.com"

  setup do
    @key = OpenSSL::PKey::RSA.generate(2048)
    # Clerk's key set arrives as parsed JSON, with string keys.
    @jwks = JSON.parse({ keys: [ JWT::JWK.new(@key, kid: "key-1", use: "sig", alg: "RS256").export ] }.to_json)
    @issuer_before = ENV["CLERK_ISSUER"]
    ENV["CLERK_ISSUER"] = ISSUER
    @cache_before = Rails.cache
    Rails.cache = ActiveSupport::Cache::MemoryStore.new
    Rails.cache.write(ClerkAuth::JWKS_CACHE_KEY, @jwks)
  end

  teardown do
    ENV["CLERK_ISSUER"] = @issuer_before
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

  private

  def claims(**changes)
    { sub: "user_1", iss: ISSUER, exp: 5.minutes.from_now.to_i }.merge(changes)
  end

  def token(key: @key, **changes)
    JWT.encode(claims(**changes), key, "RS256", { kid: "key-1" })
  end

  def verify(token)
    ClerkAuth.verify(token)
  end
end
