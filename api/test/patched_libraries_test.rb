require "test_helper"

# bundler-audit only reads Gemfile.lock, so it can't see a library that falls back to Ruby's own copy.
class PatchedLibrariesTest < ActiveSupport::TestCase
  test "YAML is read by the patched gem, not by Ruby's older copy" do
    assert_operator Gem::Version.new(Psych::VERSION), :>=, Gem::Version.new("5.5.4")
  end
end
