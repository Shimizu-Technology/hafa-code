# Deletes shared links, unused invitations and rate-limit rows that have run out.
# The server keeps no clock for this: a sign-in or a new shared link starts it, at most once a day.
class ExpiredData
  KEY = "expired-data-clean-up"

  class << self
    def clean_up_daily
      return if ApiRateLimit.exists?(key: KEY, window_started_at: 1.day.ago..)
      return if ApiRateLimit.exceeded?(KEY, limit: 1, period: 1.day)

      clean_up
    rescue => e
      # Whoever is signing in or sharing has nothing to do with this.
      Rails.logger.error("[ExpiredData] clean-up failed: #{e.class}")
    end

    def clean_up
      now = Time.current
      ProjectShare.where(expires_at: ...now).delete_all
      OrganizationInvitation.where(accepted_at: nil, expires_at: ...now).delete_all
      ApiRateLimit.where(window_started_at: ...1.day.ago).delete_all
    end
  end
end
