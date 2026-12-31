Resend.api_key = ENV["RESEND_API_KEY"] if ENV["RESEND_API_KEY"].present?

# A teacher waits while invitations are sent, and the Resend library has no time limit of its own. It uses HTTParty,
# so this holds for each HTTParty request that doesn't name its own limit.
HTTParty::Basement.open_timeout 3
HTTParty::Basement.read_timeout 8
