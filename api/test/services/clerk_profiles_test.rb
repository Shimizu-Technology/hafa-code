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

  test "a clear no from Clerk ends a kept answer, and a failure leaves it" do
    [ PROFILE, {}, { email: nil } ].each { |answer| @answers << answer }
    ClerkProfiles.ask_alone("one")
    ClerkProfiles.ask_alone("one")
    assert_equal PROFILE, ClerkProfiles.kept("one")

    ClerkProfiles.ask_alone("one")
    assert_nil ClerkProfiles.kept("one")
  end

  test "an older question that is answered late doesn't replace a newer answer" do
    newer = PROFILE.merge(email: "newer@example.test")
    [ newer, { email: nil } ].each do |answer|
      late = Queue.new
      ClerkProfiles.define_singleton_method(:fetch) { |_| late.push(:started) && Thread.current[:answer].pop }
      ask = ->(queue) { Thread.new { Thread.current[:answer] = queue; ClerkProfiles.ask_alone("one") }.tap { late.pop } }
      older = ask.(first = Queue.new)
      latest = ask.(second = Queue.new)
      second << answer
      latest.join
      first << PROFILE
      older.join

      assert_equal [ (answer if answer[:email]) ], [ ClerkProfiles.kept("one") ]
    end
  end

  test "Clerk's answers that are clear, and those that are not" do
    ClerkProfiles.define_singleton_method(:fetch, @fetch_before)
    get, key = HTTParty.method(:get), ENV["CLERK_SECRET_KEY"]
    ENV["CLERK_SECRET_KEY"] = "test-only"
    answer = ->(code, body = nil) do
      HTTParty.define_singleton_method(:get) { |*, **| Struct.new(:success?, :code, :parsed_response).new(code == 200, code, body) }
      ClerkProfiles.send(:fetch, "one")
    end

    assert_equal({ email: nil }, answer.(404))
    assert_equal({ email: nil }, answer.(200, { "email_addresses" => [ { "email_address" => "a@example.test", "verification" => { "status" => "unverified" } } ] }).slice(:email))
    [ 401, 429, 500 ].each { |code| assert_equal({}, answer.(code)) }
  ensure
    HTTParty.define_singleton_method(:get, get)
    ENV["CLERK_SECRET_KEY"] = key
  end

  test "an answer belongs to the Clerk instance that gave it" do
    ENV["CLERK_ISSUER"] = "https://before.example.test"
    @answers << PROFILE
    ClerkProfiles.ask("one", wait: true)
    ENV["CLERK_ISSUER"] = "https://after.example.test"

    assert_nil ClerkProfiles.kept("one")
  end
end
