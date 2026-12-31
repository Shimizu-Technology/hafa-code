module ClerkAuthenticatable
  extend ActiveSupport::Concern

  private

  # `fresh` asks Clerk for the address as it is now, for a request that gives something to whoever has it.
  def authenticate_user!(fresh: false)
    header = request.headers["Authorization"]
    unless header.present?
      render_unauthorized("Missing authorization header")
      return
    end

    token = header.split.last
    decoded = ClerkAuth.verify(token)
    unless decoded
      render_unauthorized("Invalid or expired token")
      return
    end

    @current_user = find_or_create_user(
      clerk_id: decoded["sub"],
      email: (decoded["email"] if ClerkAuth.test_token?(token)),
      first_name: decoded["first_name"],
      last_name: decoded["last_name"],
      fresh: fresh
    )

    return if @current_user
    return render_email_unconfirmed if decoded["sub"].present? && verified_email.nil?

    render_unauthorized("Unable to authenticate user")
  end

  def current_user
    @current_user
  end

  # The address of this sign-in, once Clerk has verified it. The one stored with the user may be older than that rule.
  def verified_email
    @verified_email
  end

  # `email` is a verified address or nil. Only a verified one says whose account this is, or what it may do.
  # It never comes from a real token, which can't say whether the address in it is the one that was verified.
  def find_or_create_user(clerk_id:, email:, first_name:, last_name:, fresh: false)
    return nil if clerk_id.blank?

    user = User.find_by(clerk_id: clerk_id)
    if email.blank? && ENV["CLERK_SECRET_KEY"].present?
      profile = kept_profile(user) unless fresh
      unless profile
        profile = fresh ? ClerkProfiles.ask_alone(clerk_id) : ClerkProfiles.ask(clerk_id, wait: user.nil?)
        # Clerk can take seconds, and the account can have changed meanwhile.
        user = User.find_by(clerk_id: clerk_id)
      end
      email = profile[:email]
      first_name ||= profile[:first_name]
      last_name ||= profile[:last_name]
    end

    @verified_email = email.presence
    if user
      updates = { last_sign_in_at: Time.current }
      updates[:email] = email if email.present? && email != user.email
      updates[:first_name] = first_name if first_name.present?
      updates[:last_name] = last_name if last_name.present?
      updates[:role] = :admin if owner_admin_email?(email) && !user.admin?
      save_or_leave(user, updates)
      return user
    end

    # Without an address nobody can say whether this person has an account already, and a new one would hide it.
    return nil if email.blank?

    user = User.find_by("LOWER(email) = ?", email.downcase)
    if user
      linked = save_or_leave(
        user,
        clerk_id: clerk_id,
        first_name: first_name,
        last_name: last_name,
        last_sign_in_at: Time.current,
        role: owner_admin_email?(email) ? :admin : user.role
      )
      return (user if linked)
    end

    invited_to_organization = OrganizationInvitation.pending.exists?(email: email.downcase)
    if Rails.env.production? && !allow_open_signup? && !invited_to_organization
      Rails.logger.warn("Sign-in refused: sign-ups are closed")
      return nil
    end

    user = User.new
    saved = save_or_leave(
      user,
      clerk_id: clerk_id,
      email: email,
      first_name: first_name,
      last_name: last_name,
      role: owner_admin_email?(email) ? :admin : :student,
      last_sign_in_at: Time.current
    )
    return user if saved

    # Another first request of the same person made the account meanwhile.
    User.find_by("clerk_id = ? AND LOWER(email) = ?", clerk_id, email.downcase)
  end

  # The address or the Clerk ID can belong to another account already. Then this one stays as it is, and the
  # address counts for nothing in this request: it can't say whose account this is.
  def save_or_leave(user, updates)
    return true if user.update(updates)

    leave_unchanged(user, user.errors.attribute_names.join(", "))
  rescue ActiveRecord::RecordNotUnique
    leave_unchanged(user, "taken meanwhile")
  end

  def leave_unchanged(user, reason)
    Rails.logger.warn("Sign-in left user #{user.id || "(new)"} unchanged: #{reason}")
    user.restore_attributes
    @verified_email = nil
    false
  end

  # A kept answer only says who a person we know is. An address that gives an account, a class or a role is asked for now.
  def kept_profile(user)
    kept = ClerkProfiles.kept(user.clerk_id) if user
    kept if kept && (user.admin? || !owner_admin_email?(kept[:email]))
  end

  def owner_admin_email?(email)
    normalized = email.to_s.strip.downcase
    return false if normalized.blank?

    ENV.fetch("OWNER_ADMIN_EMAILS", "").split(",").map { |candidate| candidate.strip.downcase }.include?(normalized)
  end

  def allow_open_signup?
    Rails.env.development? || Rails.env.test? || ActiveModel::Type::Boolean.new.cast(ENV["ALLOW_OPEN_SIGNUPS"])
  end

  def render_unauthorized(message = "Unauthorized")
    render json: { error: message }, status: :unauthorized
  end

  # Clerk didn't answer, or has no verified address yet. Asking again later can work.
  def render_email_unconfirmed
    render json: { error: "We couldn't confirm your email address right now. Try again in a moment.", code: "email_unconfirmed" }, status: :service_unavailable
  end

  def render_forbidden(message = "Forbidden")
    render json: { error: message }, status: :forbidden
  end
end
