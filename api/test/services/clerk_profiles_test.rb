require "test_helper"

class ClerkProfilesTest < ActiveSupport::TestCase
  PROFILE = { email: "student@example.test", first_name: "Student", last_name: nil }.freeze

  setup do
    ClerkProfiles.forget
    @issuer_before = ENV["CLERK_ISSUER"]
    @fetch_before = ClerkProfiles.method(:fetch)
    @started = Queue.new
    @answers = Queue.new
    started, answers = @started, @answers
    ClerkProfiles.define_singleton_method(:fetch) do |clerk_id|
      started << clerk_id
      answers.pop
    end
  end

  teardown do
    ClerkProfiles.define_singleton_method(:fetch, @fetch_before)
    ENV["CLERK_ISSUER"] = @issuer_before
    ClerkProfiles.forget
  end

  test "for people we know one request asks at a time, and everyone else goes on without an answer" do
    first = Thread.new { ClerkProfiles.ask("one", wait: false) }
    assert_equal "one", @started.pop

    assert_equal({}, ClerkProfiles.ask("one", wait: false))
    assert_equal({}, ClerkProfiles.ask("two", wait: false))
    assert_empty @started
    @answers << PROFILE
    assert_equal PROFILE, first.value

    @answers << {}
    ClerkProfiles.ask("two", wait: false)
    assert_equal "two", @started.pop
  end

  test "for a new person one request asks, and the others share its answer" do
    first = Thread.new { ClerkProfiles.ask("one", wait: true) }
    assert_equal "one", @started.pop
    others = Array.new(3) { Thread.new { ClerkProfiles.ask("one", wait: true) } }
    Thread.pass until others.all?(&:stop?)
    @answers << PROFILE

    assert_equal [ PROFILE ] * 4, [ first, *others ].map(&:value)
    assert_empty @started
    assert_equal PROFILE, ClerkProfiles.kept("one")
  end

  test "a failure frees the others too, and the next request asks again" do
    first = Thread.new { ClerkProfiles.ask("one", wait: true) }
    @started.pop
    other = Thread.new { ClerkProfiles.ask("one", wait: true) }
    Thread.pass until other.stop?
    @answers << {}

    assert_equal [ {}, {} ], [ first.value, other.value ]
    assert_nil ClerkProfiles.kept("one")
    @answers << PROFILE
    assert_equal PROFILE, ClerkProfiles.ask("one", wait: false)
  end

  test "an answer belongs to the Clerk instance that gave it" do
    ENV["CLERK_ISSUER"] = "https://before.example.test"
    @answers << PROFILE
    ClerkProfiles.ask("one", wait: true)
    ENV["CLERK_ISSUER"] = "https://after.example.test"

    assert_nil ClerkProfiles.kept("one")
  end
end
