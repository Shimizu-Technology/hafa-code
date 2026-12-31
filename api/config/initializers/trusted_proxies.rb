# Our host, Render, puts Cloudflare in front of the server. Without Cloudflare's addresses here, `request.remote_ip`
# is Cloudflare's address, and everyone behind it shares one limit. With them it is the visitor's.
#
# The list is from https://www.cloudflare.com/ips-v4 and https://www.cloudflare.com/ips-v6 (January 1, 2027). If it gets
# old, visitors who come through a new range share limits again, and nothing worse.
#
# `X-Forwarded-For` is read from its end, so an address that a visitor puts in front of it doesn't count.
cloudflare = %w[
  173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22 141.101.64.0/18
  108.162.192.0/18 190.93.240.0/20 188.114.96.0/20 197.234.240.0/22 198.41.128.0/17
  162.158.0.0/15 104.16.0.0/13 104.24.0.0/14 172.64.0.0/13 131.0.72.0/22
  2400:cb00::/32 2606:4700::/32 2803:f800::/32 2405:b500::/32 2405:8100::/32 2a06:98c0::/29 2c0f:f248::/32
].map { |range| IPAddr.new(range) }

# Setting this replaces the private addresses that Rails trusts by itself, so they are named too.
Rails.application.config.action_dispatch.trusted_proxies = ActionDispatch::RemoteIp::TRUSTED_PROXIES + cloudflare
