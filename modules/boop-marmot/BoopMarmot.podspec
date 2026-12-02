require 'digest'

patch_bytes = %w[mdk-0.19.0.patch mdk-0.19.0-chat-routes.patch mdk-0.19.0-device-projections.patch mdk-0.19.0-outgoing-queue.patch mdk-0.19.0-outgoing-polls.patch]
  .map { |name| File.binread(File.join(__dir__, name)) }.join
revision = Digest::SHA256.hexdigest(patch_bytes)[0, 12]
sdk = "sdk/marmotkit-ios-0.19.0-boop-#{revision}"
root = File.expand_path('../..', __dir__)
Dir.chdir(root) do
  raise 'Unable to prepare MarmotKit 0.19.0 for iOS' unless system('bun', 'scripts/fetch-marmotkit.ts', 'ios')
end

Pod::Spec.new do |s|
  s.name = 'BoopMarmot'
  s.version = '1.0.0'
  s.summary = 'Boop native Marmot messaging'
  s.license = { :type => 'GPL-3.0' }
  s.author = 'Boop'
  s.homepage = 'https://github.com/orielhaim/Boop'
  s.source = { :git => 'https://github.com/orielhaim/Boop.git' }
  s.platforms = { :ios => '18.0' }
  s.swift_version = '5.9'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.dependency 'BoopSocial'
  s.source_files = 'ios/*.swift', "#{sdk}/MarmotKit.swift"
  s.vendored_frameworks = "#{sdk}/MarmotKit.xcframework"
  s.resource_bundles = { 'BoopMarmotPrivacy' => ["#{sdk}/PrivacyInfo.xcprivacy"] }
  s.frameworks = 'Security', 'SystemConfiguration'
end
