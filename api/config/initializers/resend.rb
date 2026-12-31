Resend.api_key = ENV["RESEND_API_KEY"] if ENV["RESEND_API_KEY"].present?

# A teacher waits while invitations are sent, and the Resend library has no time limit of its own. It uses HTTParty,
# so these hold for every HTTParty request, also for one that only says `timeout`. Clerk's calls name each limit.
HTTParty::Basement.open_timeout 3
HTTParty::Basement.read_timeout 8
