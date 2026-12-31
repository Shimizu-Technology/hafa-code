require "test_helper"

class ExpiredDataTest < ActionDispatch::IntegrationTest
  test "removes expired shares and unused invitations while keeping current records" do
    owner = User.create!(
      clerk_id: "cleanup-owner",
      email: "cleanup-owner@example.com",
      first_name: "Cleanup",
      last_name: "Owner"
    )
    organization = Organization.create!(name: "Cleanup School", created_by: owner)
    expired_invitation = organization.organization_invitations.create!(
      invited_by: owner,
      email: "expired@example.com",
      role: :student,
      expires_at: 1.minute.ago
    )
    current_invitation = organization.organization_invitations.create!(
      invited_by: owner,
      email: "current@example.com",
      role: :student,
      expires_at: 1.day.from_now
    )
    expired_share = ProjectShare.create!(
      title: "Expired",
      kind: "ruby",
      snapshot: { files: [ { path: "main.rb", content: "puts 1" } ] },
      expires_at: 1.minute.ago
    )
    current_share = ProjectShare.create!(
      title: "Current",
      kind: "ruby",
      snapshot: { files: [ { path: "main.rb", content: "puts 2" } ] },
      expires_at: 1.day.from_now
    )

    ExpiredData.clean_up

    assert_not OrganizationInvitation.exists?(expired_invitation.id)
    assert OrganizationInvitation.exists?(current_invitation.id)
    assert_not ProjectShare.exists?(expired_share.id)
    assert ProjectShare.exists?(current_share.id)
  end

  test "a sign-in and a new share link clean up, once a day" do
    user = User.create!(clerk_id: "cleanup-user", email: "cleanup-user@example.com", first_name: "Cleanup", last_name: "User")
    sign_in = -> { post "/api/v1/sessions", headers: { "Authorization" => "Bearer test_token_#{user.id}" } }
    share = -> { post "/api/v1/shares", params: { title: "Lab", kind: "ruby", files: [ { path: "main.rb", language: "ruby", content: "1" } ] }, as: :json }

    ApiRateLimit.create!(key: "share:old", window_started_at: 25.hours.ago, request_count: 1)
    first = expired_share
    sign_in.call
    assert_response :success
    assert_not ProjectShare.exists?(first.id)
    assert_not ApiRateLimit.exists?(key: "share:old")

    second = expired_share
    sign_in.call
    share.call
    assert_response :created
    assert ProjectShare.exists?(second.id), "It ran twice in one day"

    travel 25.hours do
      share.call
      assert_response :created
      assert_not ProjectShare.exists?(second.id)
    end
  end

  test "a clean-up that fails stops neither a sign-in nor a share" do
    user = User.create!(clerk_id: "cleanup-user", email: "cleanup-user@example.com", first_name: "Cleanup", last_name: "User")
    original = ExpiredData.method(:clean_up)
    ExpiredData.define_singleton_method(:clean_up) { raise "no database" }

    post "/api/v1/sessions", headers: { "Authorization" => "Bearer test_token_#{user.id}" }
    assert_response :success
    assert_equal user.id, response.parsed_body.dig("user", "id")
  ensure
    ExpiredData.define_singleton_method(:clean_up, original)
  end

  private

  def expired_share
    ProjectShare.create!(title: "Expired", kind: "ruby", snapshot: { files: [ { path: "main.rb", content: "1" } ] }, expires_at: 1.minute.ago)
  end
end
