require "test_helper"

# Two first requests of one new person at the same moment, on connections of their own.
class FirstSignInTest < ActionDispatch::IntegrationTest
  self.use_transactional_tests = false

  PERSON = "first-sign-in-test"

  setup do
    ClerkProfiles.forget
    @verify = ClerkAuth.method(:verify)
    @fetch = ClerkProfiles.method(:fetch)
    @key = ENV["CLERK_SECRET_KEY"]
    ENV["CLERK_SECRET_KEY"] = "test-only"
    ClerkAuth.define_singleton_method(:verify) { |_| { "sub" => PERSON } }
    ClerkProfiles.define_singleton_method(:fetch) { |_| { email: "first-sign-in@example.test", first_name: "New", last_name: nil } }
  end

  teardown do
    ClerkAuth.define_singleton_method(:verify, @verify)
    ClerkProfiles.define_singleton_method(:fetch, @fetch)
    ENV["CLERK_SECRET_KEY"] = @key
    ClerkProfiles.forget
    User.where(clerk_id: PERSON).delete_all
  end

  # Lets no account be saved until both requests are about to: both have seen by then that there is none.
  class Hold
    def initialize = @both = Concurrent::CyclicBarrier.new(2)
    def start(_name, _id, payload) = (@both.wait(5) if payload[:sql].start_with?('INSERT INTO "users"'))
    def finish(*) = nil
  end

  test "both get in, with one account" do
    subscriber = ActiveSupport::Notifications.subscribe("sql.active_record", Hold.new)
    statuses = Array.new(2) do
      Thread.new { open_session.get("/api/v1/projects", headers: { "Authorization" => "Bearer any" }) }
    end.map(&:value)

    assert_equal [ 200, 200 ], statuses
    assert_equal 1, User.where(clerk_id: PERSON).count
  ensure
    ActiveSupport::Notifications.unsubscribe(subscriber)
  end
end
