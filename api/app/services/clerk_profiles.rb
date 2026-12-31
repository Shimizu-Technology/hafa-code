# What Clerk says about a person: the verified address and the name. A good answer is kept for a minute, so that a
# class at work doesn't wait for Clerk on every request. It is kept in this process's memory only, never in a file.
class ClerkProfiles
  KEEP_FOR = 1.minute
  KEPT = ActiveSupport::Cache::MemoryStore.new(size: 4.megabytes)
  ASKING = Concurrent::Map.new

  class << self
    def kept(clerk_id)
      KEPT.read(key(clerk_id))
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
      fetch(clerk_id).tap do |profile|
        KEPT.write(key(clerk_id), profile, expires_in: KEEP_FOR) if profile[:email].present?
      end
    end

    def forget
      KEPT.clear
    end

    private

    # Another Clerk instance is another set of people.
    def key(clerk_id)
      "#{ENV["CLERK_ISSUER"]} #{clerk_id}"
    end

    def fetch(clerk_id)
      response = HTTParty.get(
        "https://api.clerk.com/v1/users/#{clerk_id}",
        headers: { "Authorization" => "Bearer #{ENV.fetch('CLERK_SECRET_KEY')}" },
        timeout: 5, open_timeout: 5, read_timeout: 5
      )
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
