require "cgi"

class OrganizationInviteEmailService
  BRAND_NAME = "Hafa Code"
  DEFAULT_REPLY_TO_EMAIL = "support@shimizu-technology.com"
  NOT_SENT = "The email wasn't sent. Copy the link and send it yourself."
  NOT_SURE = "We can't tell if the email went out. Copy the link and send it yourself to be sure. Sending it again could send it twice."
  # The service said no, or we never reached it. After any other error the email may have gone out.
  REFUSED = [
    Resend::Error::InvalidRequestError, Resend::Error::RateLimitExceededError,
    Net::OpenTimeout, SocketError, Errno::ECONNREFUSED, Errno::EHOSTUNREACH, Errno::ENETUNREACH
  ].freeze

  class << self
    def configured?
      ENV["RESEND_API_KEY"].present? && from_email.present?
    end

    # Emails each invitation its link, in one request, and notes on each what became of it.
    # Takes up to 100 invitations as { invitation => link }, and returns those that nobody revoked meanwhile.
    def deliver(links)
      invitations = links.keys
      return invitations unless configured?

      outcomes = send_all(invitations, links.map { |invitation, invitation_url| message(invitation, invitation_url) })
      invitations.zip(outcomes).filter_map { |invitation, outcome| invitation if note(invitation, outcome) }
    end

    private

    # For each invitation the ID of its email, :refused, or :unclear. An error is logged by its kind only: the message
    # can quote someone's address.
    def send_all(invitations, messages)
      read_answer(Resend::Batch.send(messages, options: { batch_validation: "permissive", idempotency_key: idempotency_key(invitations) }), messages.size)
    rescue StandardError => e
      # The library has no class of its own for "forbidden", such as a sender's domain that isn't set up.
      refused = REFUSED.any? { |kind| e.is_a?(kind) } || (e.is_a?(Resend::Error) && e.instance_variable_get(:@code) == 403)
      Rails.logger.error("[OrgInviteEmail] #{refused ? "nothing sent" : "no clear answer"}: #{e.class}")
      messages.map { refused ? :refused : :unclear }
    end

    # The answer holds an ID for each email that went out, in our order, and the places of the ones that were refused.
    # When the two don't add up, we can't say which ID belongs to whom.
    def read_answer(response, count)
      refused = Array(response[:errors]).map { |error| error["index"] }
      ids = Array(response[:data]).map { |email| email["id"].presence }
      places = (0...count).to_a - refused
      return [ :unclear ] * count unless ids.all? && ids.uniq.size == ids.size && ids.size == places.size && count - refused.size == places.size

      Array.new(count) { |place| refused.include?(place) ? :refused : ids[places.index(place)] }
    end

    # The same until an answer is clear, so that a second try can't send a second email. A renewed link is a new email.
    def idempotency_key(invitations)
      Digest::SHA256.hexdigest(invitations.map { |invitation| [ invitation.id, invitation.token, invitation.send_attempts ] }.to_json)
    end

    # While we waited, someone may have renewed or revoked the invitation, or the student accepted it. Then this is
    # about an old link and isn't saved. Returns whether the invitation is still there.
    def note(invitation, outcome)
      Rails.logger.info("[OrgInviteEmail] invitation #{invitation.id}: #{outcome.is_a?(Symbol) ? outcome : "sent"}")
      result = case outcome
      when :refused then { delivery_status: "failed", delivery_error: NOT_SENT, send_attempts: invitation.send_attempts + 1 }
      when :unclear then { delivery_status: "unknown", delivery_error: NOT_SURE }
      else { delivery_status: "sent", delivery_error: nil, last_sent_at: Time.current, send_attempts: invitation.send_attempts + 1, provider_message_id: outcome }
      end
      # The teacher hears it even if it can't be saved.
      invitation.assign_attributes(result)
      OrganizationInvitation.where(id: invitation.id, token: invitation.token, accepted_at: nil).update_all(result.merge(updated_at: Time.current))
      invitation.reload
      true
    rescue ActiveRecord::RecordNotFound
      false
    rescue ActiveRecord::ActiveRecordError => e
      Rails.logger.error("[OrgInviteEmail] could not save what became of invitation #{invitation.id}: #{e.class}")
      true
    end

    def message(invitation, invitation_url)
      {
        from: from_email,
        reply_to: reply_to_email,
        to: invitation.email,
        subject: "#{invitation.invited_by.full_name} invited you to #{invitation.organization.name} on #{BRAND_NAME}",
        html: invite_html(invitation: invitation, invitation_url: invitation_url),
        text: invite_text(invitation: invitation, invitation_url: invitation_url)
      }
    end

    def from_email
      ENV["RESEND_FROM_EMAIL"].presence || ENV["MAILER_FROM_EMAIL"].presence
    end

    def reply_to_email
      ENV["MAILER_REPLY_TO_EMAIL"].presence || DEFAULT_REPLY_TO_EMAIL
    end

    def h(value)
      CGI.escapeHTML(value.to_s)
    end

    def invite_text(invitation:, invitation_url:)
      inviter = invitation.invited_by.full_name.presence || invitation.invited_by.email
      <<~TEXT
        #{inviter} invited you to #{invitation.organization.name} on #{BRAND_NAME}.

        You were invited as #{invitation.role == "instructor" ? "an instructor" : "a student"}.

        Open this link to accept the invitation:
        #{invitation_url}

        If you do not have an account yet, create one with #{invitation.email}; Hafa Code will create your personal account and then add you to the classroom workspace.
      TEXT
    end

    def invite_html(invitation:, invitation_url:)
      organization_name = h(invitation.organization.name)
      inviter = h(invitation.invited_by.full_name.presence || invitation.invited_by.email)
      invitee_email = h(invitation.email)
      role_label = invitation.role == "instructor" ? "Instructor" : "Student"
      expires_at = invitation.expires_at&.strftime("%b %-d, %Y")

      <<~HTML
        <!doctype html>
        <html>
          <head>
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <meta name="color-scheme" content="light dark">
            <meta name="supported-color-schemes" content="light dark">
            <title>#{h(BRAND_NAME)} classroom invitation</title>
            <style>
              :root { color-scheme: light dark; supported-color-schemes: light dark; }
              body, .email-shell { background: #fff6e4 !important; }
              .invite-card { background: #fffaf1 !important; }
              .info-box { background: #f3eadc !important; }
              @media screen and (max-width: 560px) {
                .outer-pad { padding: 0 !important; }
                .invite-card { width: 100% !important; max-width: 100% !important; border-radius: 0 !important; border-left: 0 !important; border-right: 0 !important; }
                .content-pad { padding-left: 22px !important; padding-right: 22px !important; }
                .invite-heading { font-size: 25px !important; line-height: 1.18 !important; }
                .cta-link { display: block !important; padding-left: 24px !important; padding-right: 24px !important; }
              }
            </style>
          </head>
          <body bgcolor="#fff6e4" style="margin:0; padding:0; background:#fff6e4; font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif; -webkit-font-smoothing:antialiased;">
            <table class="email-shell" role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#fff6e4" style="background:#fff6e4;">
              <tr>
                <td class="outer-pad" align="center" style="padding:40px 16px;">
                  <table class="invite-card" role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#fffaf1" style="max-width:560px; background:#fffaf1; border:1px solid #eadfce; border-radius:16px; overflow:hidden;">
                    <tr><td style="height:4px; background:#ff5b45; font-size:0; line-height:0;">&nbsp;</td></tr>
                    <tr>
                      <td class="content-pad" style="padding:30px 34px 0; text-align:center;">
                        <p style="margin:0 0 10px; color:#c93422; font-size:12px; letter-spacing:0.18em; text-transform:uppercase; font-weight:800;">Classroom invitation</p>
                        <h1 class="invite-heading" style="margin:0; color:#14110f; font-size:30px; line-height:1.22; font-weight:800;">Join #{organization_name} on #{h(BRAND_NAME)}</h1>
                      </td>
                    </tr>
                    <tr>
                      <td class="content-pad" style="padding:20px 34px 0; text-align:center;">
                        <p style="margin:0; color:#5b5048; font-size:16px; line-height:1.65;">
                          #{inviter} invited you as <strong style="color:#14110f;">#{h(role_label)}</strong>.
                        </p>
                      </td>
                    </tr>
                    <tr>
                      <td class="content-pad" style="padding:22px 34px 0;">
                        <table class="info-box" role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#f3eadc" style="background:#f3eadc; border:1px solid #dfd1bf; border-radius:12px;">
                          <tr>
                            <td style="padding:18px;">
                              <p style="margin:0 0 6px; color:#c93422; font-size:11px; letter-spacing:0.16em; text-transform:uppercase; font-weight:800;">How it works</p>
                              <p style="margin:0; color:#5b5048; font-size:14px; line-height:1.65;">
                                Sign in if you already have an account, or create one with <strong style="color:#14110f;">#{invitee_email}</strong>.
                                Hafa Code will keep your personal projects separate and add this classroom workspace after you accept.
                              </p>
                              #{expires_at ? "<p style=\"margin:10px 0 0; color:#7b6f65; font-size:13px; line-height:1.5;\">This invitation expires on #{h(expires_at)}.</p>" : ""}
                            </td>
                          </tr>
                        </table>
                      </td>
                    </tr>
                    <tr>
                      <td class="content-pad" align="center" style="padding:26px 34px 0;">
                        <table role="presentation" cellspacing="0" cellpadding="0">
                          <tr>
                            <td style="border-radius:999px; background:#ff5b45;">
                              <a class="cta-link" href="#{h(invitation_url)}" target="_blank" style="display:inline-block; padding:15px 34px; color:#ffffff; text-decoration:none; font-size:16px; font-weight:800;">Accept invitation</a>
                            </td>
                          </tr>
                        </table>
                      </td>
                    </tr>
                    <tr>
                      <td class="content-pad" style="padding:18px 34px 34px; text-align:center;">
                        <p style="margin:0 0 5px; color:#7b6f65; font-size:12px;">Or copy and paste this link:</p>
                        <p style="margin:0; color:#136f63; font-size:12px; line-height:1.55; word-break:break-all;">
                          <a href="#{h(invitation_url)}" style="color:#136f63; text-decoration:underline;">#{h(invitation_url)}</a>
                        </p>
                        <p style="margin:18px 0 0; color:#9a8d80; font-size:12px; line-height:1.5;">If you were not expecting this invitation, you can ignore this email.</p>
                      </td>
                    </tr>
                  </table>
                </td>
              </tr>
            </table>
          </body>
        </html>
      HTML
    end
  end
end
