require 'fileutils'
require 'json'
require 'open3'
require 'tmpdir'
require 'yaml'

root = File.expand_path('../../..', __dir__)
workflow = YAML.safe_load_file(File.join(root, '.github/workflows/trailcam-release.yml'))
builder = YAML.safe_load_file(File.join(root, '.github/workflows/trailcam-build.yml'))
attacher = YAML.safe_load_file(File.join(root, '.github/workflows/trailcam-release-assets.yml'))
jobs = workflow.fetch('jobs')
tag_job = jobs.fetch('check')
build = jobs.fetch('build')
publish = jobs.fetch('publish')
assets = jobs.fetch('assets')
tag_steps = tag_job.fetch('steps')
build_steps = builder.fetch('jobs').fetch('build').fetch('steps')
publish_steps = publish.fetch('steps')
attach_steps = attacher.fetch('jobs').fetch('attach').fetch('steps')
registry = 'https://registry.npmjs.org'
count = 0
check = lambda do |name, condition|
  abort "FAIL: #{name}" unless condition
  count += 1
  puts "ok #{count} - #{name}"
end

check.call('only published GitHub releases trigger publication', workflow.fetch('on') == {
  'release' => { 'types' => ['published'] }
})
check.call('only the publish job can request an OIDC token',
  workflow.fetch('permissions') == { 'contents' => 'read' } &&
    builder.fetch('permissions') == { 'contents' => 'read' } &&
    jobs.keys == %w[check build publish assets] &&
    [tag_job, build].none? { |job| job.key?('permissions') || job.key?('environment') } &&
    publish.fetch('needs') == 'build' &&
    publish.fetch('environment') == 'npm-release' &&
    publish.fetch('permissions') == { 'contents' => 'read', 'id-token' => 'write' })
check.call('after publishing, only the asset job can write the release',
  assets == { 'needs' => 'publish', 'permissions' => { 'contents' => 'write' },
              'uses' => './.github/workflows/trailcam-release-assets.yml',
              'with' => { 'tag' => '${{ github.event.release.tag_name }}' } } &&
    attacher.fetch('permissions') == { 'contents' => 'read' } &&
    attacher.fetch('jobs').fetch('attach').fetch('permissions') == { 'contents' => 'write' })
check.call('the release builds the tagged commit at the checked version with the shared builder',
  build == { 'needs' => 'check', 'uses' => './.github/workflows/trailcam-build.yml',
             'with' => { 'ref' => '${{ github.sha }}', 'version' => '${{ needs.check.outputs.version }}' } })
uses = (tag_steps + build_steps + publish_steps + attach_steps).filter_map { |step| step['uses'] }
check.call('every action is pinned to a full SHA', !uses.empty? && uses.all? { |ref| ref.match?(/@[0-9a-f]{40}\z/) })
check.call('the publish job neither checks out nor builds the project',
  publish_steps.none? { |step| step['uses']&.start_with?('actions/checkout@') } &&
    publish_steps.none? { |step| step['run'].to_s.match?(/\b(?:bun|build-check\.sh|pack\.ts)\b/) })
check.call('public npm publishing uses no static credential',
  [tag_steps[0], build_steps[0]].all? { |step| step.fetch('with').fetch('persist-credentials') == false } &&
    publish_steps[0].fetch('with').fetch('registry-url') == registry &&
    !(workflow.to_s + builder.to_s).match?(/\b(?:secrets\.|NPM_TOKEN\b|NODE_AUTH_TOKEN\b)/))

tag_step = tag_steps.find { |step| step['name'] == 'Check release tag' }
pack_step = build_steps.find { |step| step['run'].to_s.start_with?('bash scripts/trailcam/build-check.sh ') }
upload = build_steps.find { |step| step['uses']&.start_with?('actions/upload-artifact@') }
download = publish_steps.find { |step| step['uses']&.start_with?('actions/download-artifact@') }
publish_step = publish_steps.last
check.call('build and pack, then upload the tarball',
  tag_step && pack_step && upload && build_steps.index(pack_step) < build_steps.index(upload))
check.call('the publish job downloads the artifact the build job uploaded',
  download && upload.dig('with', 'name') == download.dig('with', 'name') &&
    upload.dig('with', 'path') == 'dist/trailcam-*.tgz' &&
    download.dig('with', 'path') == '${{ runner.temp }}/trailcam-package' &&
    publish_steps.index(download) < publish_steps.index(publish_step))
check.call('only the verified build step receives the GitHub token',
  pack_step.dig('env', 'GITHUB_TOKEN') == '${{ github.token }}' &&
    [workflow, builder, tag_job, publish, *tag_steps, *(build_steps - [pack_step]), *publish_steps]
      .none? { |entry| entry.fetch('env', {}).key?('GITHUB_TOKEN') })
check.call('tag validation and publication receive the GitHub prerelease flag',
  [tag_step, publish_step].all? { |step| step.dig('env', 'PRERELEASE') == '${{ toJSON(github.event.release.prerelease) }}' })

version = JSON.parse(File.read(File.join(root, 'trailcam.version.json'))).fetch('version')
tag_guard = lambda do |tag, prerelease|
  Open3.capture3({ 'GITHUB_REF_NAME' => tag, 'PRERELEASE' => prerelease, 'GITHUB_OUTPUT' => '/dev/stdout' },
                 'bash', '-euc', tag_step.fetch('run'), chdir: root)
end

# Run the real publish step against a fake downloaded artifact, with npm replaced by an argv printer.
run_publish = lambda do |tag, prerelease, manifest: nil, extra: nil, link: false, name: nil|
  Dir.mktmpdir do |temp|
    packed = tag.delete_prefix('v')
    source = File.join(temp, 'src', 'package')
    FileUtils.mkdir_p(source)
    File.write(File.join(source, 'package.json'),
               JSON.generate(manifest || { 'name' => '@thesiclab/trailcam', 'version' => packed }))
    File.symlink('/etc/passwd', File.join(source, 'link')) if link
    artifacts = File.join(temp, 'trailcam-package')
    FileUtils.mkdir_p(artifacts)
    tarball = File.join(artifacts, name || "trailcam-#{packed}.tgz")
    _, status = Open3.capture2e('tar', '-czf', tarball, '-C', File.join(temp, 'src'), 'package')
    abort 'tar failed' unless status.success?
    File.write(File.join(artifacts, extra), '') if extra
    env = { 'RELEASE_TAG' => tag, 'PRERELEASE' => prerelease, 'RUNNER_TEMP' => temp }
    output, status = Open3.capture2e(env, 'bash', '-euc', "npm() { printf 'npm:%s\\n' \"$@\"; }\n#{publish_step.fetch('run')}")
    args = output.lines.filter_map { |line| line.chomp.delete_prefix('npm:') if line.start_with?('npm:') }
    [status.success?, args, File.join(artifacts, "trailcam-#{packed}.tgz")]
  end
end

nightly = "#{version}-nightly.20280229"
rc = "#{version}-rc.1"
other = "#{version.split('.').first.to_i + 1}.0.0"
output, error, status = tag_guard.call("v#{version}", 'false')
abort error unless status.success?
check.call('a stable release packs the tagged version', output == "version=#{version}\n")
ok, args, tarball = run_publish.call("v#{version}", 'false')
check.call('a stable release publishes only the matching tarball to latest with provenance', ok &&
  args == ['publish', tarball, '--ignore-scripts', '--provenance', "--registry=#{registry}",
           "--@thesiclab:registry=#{registry}", '--access', 'public', '--tag', 'latest'])

[
  ['an unscoped manifest', { manifest: { 'name' => 'trailcam', 'version' => version } }],
  ['a mismatched version', { manifest: { 'name' => '@thesiclab/trailcam', 'version' => other } }],
  ['package-controlled publish settings',
   { manifest: { 'name' => '@thesiclab/trailcam', 'version' => version, 'publishConfig' => { 'registry' => 'https://evil.invalid' } } }],
  ['a second file in the artifact', { extra: 'trailcam-other.tgz' }],
  ['a symlink member', { link: true }],
  ['a tarball for another version', { name: "trailcam-#{other}.tgz" }]
].each do |label, options|
  ok, args, = run_publish.call("v#{version}", 'false', **options)
  check.call("publish refuses #{label} without calling npm", !ok && args.empty?)
end
[["v#{nightly}", 'true'], ["v#{nightly}", 'false'], ["v#{version}", 'true'], ["v#{rc}", 'true'], ["v#{rc}", 'false']].each do |tag, prerelease|
  ok, args, = run_publish.call(tag, prerelease)
  check.call("publish refuses #{tag} with prerelease=#{prerelease} without calling npm", !ok && args.empty?)
end

[
  ["v#{nightly}", 'false'], ["v#{nightly}", 'true'], ["v#{version}", 'true'], ["v#{version}", ''], [version, 'false'],
  ["v#{other}", 'false'], ["v#{rc}", 'true'], ["v#{rc}", 'false'], ["v#{version}+build", 'false']
].each do |tag, prerelease|
  output, _, status = tag_guard.call(tag, prerelease)
  check.call("reject #{tag} with prerelease=#{prerelease.inspect} before exporting anything",
    !status.success? && output.empty?)
end
puts "#{count} offline release checks passed"
