# What Clerk says about a person: the verified address and the name. A good answer is kept for a minute, so that a
# class at work doesn't wait for Clerk on every request. It is kept in this process's memory only, never in a file.
class ClerkProfiles
  KEEP_FOR = 1.minute
  KEPT = ActiveSupport::Cache::MemoryStore.new(size: 4.megabytes)
  ASKING = Concurrent::Map.new
  QUESTIONS = Concurrent::AtomicFixnum.new
  KEEPING = Mutex.new

  class << self
    def kept(clerk_id)
      KEPT.read(key(clerk_id))&.fetch(:profile)
    end

    # Asks now, but not twice at once. Requests of a new person (`wait`) share one answer: they need it to go on.
    # Someone we know gets in without one, as when Clerk doesn't answer. So for them only one request in the whole
    # process asks at a time, and a slow Clerk can't hold up a class.
    def ask(clerk_id, wait:)
      turn = wait ? key(clerk_id) : :known
      mine = Concurrent::IVar.new
      asking = ASKING.put_if_absent(turn, mine)
      return wait ? asking.value : {} if asking

      answer = {}
      begin
        answer = ask_alone(clerk_id)
      ensure
        ASKING.delete(turn)
        mine.set(answer)
      end
    end

    # Asks now, whoever else is asking: for an answer that can't be older than the request.
    def ask_alone(clerk_id)
      question = QUESTIONS.increment
      fetch(clerk_id).tap { |profile| keep(clerk_id, question, profile) if profile.key?(:email) }
    end

    def forget
      KEPT.clear
    end

    private

    # A clear "no" ends what was kept. The question asked last counts, also when an older one is answered after it.
    def keep(clerk_id, question, profile)
      KEEPING.synchronize do
        newest = KEPT.read(key(clerk_id))
        next if newest && newest[:question] > question

        KEPT.write(key(clerk_id), { question: question, profile: profile[:email].presence && profile }, expires_in: KEEP_FOR)
      end
    end

    # Another Clerk instance is another set of people.
    def key(clerk_id)
      "#{ENV["CLERK_ISSUER"]} #{clerk_id}"
    end

    # No `email` in it: Clerk didn't answer. A blank one: it says that there is no such person, or no verified address.
    def fetch(clerk_id)
      response = HTTParty.get(
        "https://api.clerk.com/v1/users/#{clerk_id}",
        headers: { "Authorization" => "Bearer #{ENV.fetch('CLERK_SECRET_KEY')}" },
        timeout: 5, open_timeout: 5, read_timeout: 5
      )
      return { email: nil } if response.code == 404
      return {} unless response.success?

      clerk_user = response.parsed_response
      verified = (clerk_user["email_addresses"] || []).select { |entry| entry["email_address"].present? && entry.dig("verification", "status") == "verified" }
      primary_email = verified.find { |entry| entry["id"] == clerk_user["primary_email_address_id"] }
      {
        email: (primary_email || verified.first)&.dig("email_address"),
        first_name: clerk_user["first_name"],
        last_name: clerk_user["last_name"]
      }
    rescue => e
      Rails.logger.warn("Clerk API lookup failed: #{e.class}")
      {}
    end
  end
end
