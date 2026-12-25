require 'digest'
require 'fileutils'
require 'json'
require 'open3'
require 'tmpdir'
require 'yaml'

root = File.expand_path('../../..', __dir__)
workflow = YAML.safe_load_file(File.join(root, '.github/workflows/trailcam-release.yml'))
builder = YAML.safe_load_file(File.join(root, '.github/workflows/trailcam-build.yml'))
attacher = YAML.safe_load_file(File.join(root, '.github/workflows/trailcam-release-assets.yml'))
candidate = YAML.safe_load_file(File.join(root, '.github/workflows/trailcam-rc.yml')).fetch('jobs')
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
    publish.fetch('needs') == %w[check build] &&
    publish.fetch('environment') == 'npm-release' &&
    publish.fetch('permissions') == { 'contents' => 'read', 'id-token' => 'write' })
check.call('after publishing, only the asset job can write the release',
  assets == { 'needs' => 'publish', 'if' => "${{ !cancelled() && needs.publish.result == 'success' }}",
              'permissions' => { 'contents' => 'write' },
              'uses' => './.github/workflows/trailcam-release-assets.yml',
              'with' => { 'tag' => '${{ github.event.release.tag_name }}' } } &&
    attacher.fetch('permissions') == { 'contents' => 'read' } &&
    attacher.fetch('jobs').fetch('attach').fetch('permissions') == { 'contents' => 'write' })
check.call('without an RC, the release builds the tagged commit and version with the shared builder',
  build == { 'needs' => 'check', 'if' => "needs.check.outputs.rc == ''", 'uses' => './.github/workflows/trailcam-build.yml',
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
rc_step = tag_steps.find { |step| step['id'] == 'rc' }
rc_upload = tag_steps.find { |step| step['uses']&.start_with?('actions/upload-artifact@') }
attach_download, attach_step = attach_steps
publish_step = publish_steps.find { |step| step['name'] == 'Publish with npm trusted publishing' }
check.call('build and pack, then upload the tarball',
  tag_step && pack_step && upload && build_steps.index(pack_step) < build_steps.index(upload))
ci_steps = YAML.safe_load_file(File.join(root, '.github/workflows/trailcam-ci.yml')).fetch('jobs').fetch('build-and-smoke').fetch('steps')
rust_cache = ['Restore Rust build cache', 'Pin Rust source mtimes']
check.call('the build restores the Rust cache exactly as CI does, before building, and never saves one',
  build_steps[0...build_steps.index(pack_step)].select { |step| rust_cache.include?(step['name']) } ==
    ci_steps.select { |step| rust_cache.include?(step['name']) } &&
    build_steps.none? { |step| step['uses'].to_s.match?(%r{\Aactions/cache(?:/save)?@}) })
nightly_workflow = YAML.safe_load_file(File.join(root, '.github/workflows/trailcam-nightly.yml'))
check.call('the shared build and the nightly can read caches but never save one',
  [builder, nightly_workflow].all? { |entry|
    entry['cache-mode'] == 'read' && entry.fetch('jobs').values.none? { |job| job.key?('cache-mode') }
  })
check.call('both release paths use one artifact for npm publish and GitHub attachment',
  [upload, rc_upload, download, attach_download].all? { |step| step.dig('with', 'name') == 'trailcam-package' } &&
    [download, attach_download].all? { |step| step.dig('with', 'path') == '${{ runner.temp }}/trailcam-package' })
check.call('only the verified build step receives the GitHub token',
  pack_step.dig('env', 'GITHUB_TOKEN') == '${{ github.token }}' &&
    [workflow, builder, tag_job, publish, *tag_steps, *(build_steps - [pack_step]), *publish_steps]
      .none? { |entry| entry.fetch('env', {}).key?('GITHUB_TOKEN') })
check.call('tag validation and publication receive the GitHub prerelease flag',
  [tag_step, publish_step].all? { |step| step.dig('env', 'PRERELEASE') == '${{ toJSON(github.event.release.prerelease) }}' })

version = JSON.parse(File.read(File.join(root, 'trailcam.version.json'))).fetch('version')
asset = "trailcam-#{version}.tgz"
repo = 'test/trailcam'
commit = 'a' * 40
other_commit = 'b' * 40
rc_tag = "v#{version}-rc.10"
bytes = "Tested tarball bytes\0\xff".b
sums = "#{Digest::SHA256.hexdigest(bytes)}  #{asset}\n"

# Stub only GitHub transport; execute the lookup step and the same script CI runs.
find_rc = lambda do |pages, checksums: sums, download: bytes, api_error: false|
  Dir.mktmpdir do |temp|
    gh_file = File.join(temp, 'gh')
    File.write(gh_file, <<~'GITHUB')
      #!/usr/bin/env ruby
      root = ENV.fetch('RUNNER_TEMP')
      case ARGV
      in ['api', '--paginate', '--slurp', 'repos/test/trailcam/releases?per_page=100']
        exit 1 if ENV.key?('API_ERROR')
        puts File.read(File.join(root, 'releases.json'))
      in ['api', %r{\Arepos/test/trailcam/git/ref/tags/v[\d.]+-rc\.(\d+)\z} => ref]
        number = ref.split('.').last.to_i
        if number == 10
          puts '{"object":{"type":"tag","sha":"annotated"}}'
        else
          puts %({"object":{"type":"commit","sha":"#{(number == 11 ? 'b' : 'a') * 40}"}})
        end
      in ['api', 'repos/test/trailcam/git/tags/annotated']
        puts %({"object":{"type":"commit","sha":"#{'a' * 40}"}})
      in ['release', 'download', tag, '--repo', 'test/trailcam', '--dir', dir, '--pattern', asset, '--pattern', 'SHA256SUMS']
        Dir.mkdir(dir)
        File.write(File.join(root, 'downloaded-tag'), tag)
        File.binwrite(File.join(dir, asset), File.binread(File.join(root, 'payload')))
        File.binwrite(File.join(dir, 'SHA256SUMS'), File.binread(File.join(root, 'checksums'))) if File.exist?(File.join(root, 'checksums'))
      else
        abort "Unexpected GitHub command: #{ARGV.inspect}"
      end
    GITHUB
    File.chmod(0o755, gh_file)
    File.write(File.join(temp, 'releases.json'), JSON.generate(pages))
    File.binwrite(File.join(temp, 'payload'), download)
    File.write(File.join(temp, 'checksums'), checksums) if checksums
    output_file = File.join(temp, 'output')
    env = { 'PATH' => "#{temp}:#{ENV.fetch('PATH')}", 'RUNNER_TEMP' => temp, 'GITHUB_REPOSITORY' => repo,
            'GITHUB_SHA' => commit, 'VERSION' => version, 'GITHUB_OUTPUT' => output_file,
            'GITHUB_STEP_SUMMARY' => File.join(temp, 'summary'),
            'API_ERROR' => (api_error ? '1' : nil) }
    output, status = Open3.capture2e(env, 'bash', '-euc', rc_step.fetch('run'), chdir: root)
    [status.success?, (File.read(output_file) if File.exist?(output_file)), output,
     (File.binread(File.join(temp, 'trailcam-package', asset)) if File.exist?(File.join(temp, 'trailcam-package', asset))),
     (File.read(File.join(temp, 'downloaded-tag')) if File.exist?(File.join(temp, 'downloaded-tag')))]
  end
end

release = lambda do |tag, assets: [asset, 'SHA256SUMS'], draft: false, prerelease: true|
  { tag_name: tag, target_commitish: other_commit, prerelease: prerelease, draft: draft,
    assets: assets.map { |name| { name: name } } }
end
ineligible = [release.call("v#{version}-rc.11").merge(target_commitish: commit),
              release.call("v#{version}-rc.12", draft: true), release.call("v#{version}-rc.13", prerelease: false),
              release.call("v#{version}-rc.14", assets: ["trailcam-#{version}-rc.14.tgz"]),
              release.call('v0.0.0-rc.20')]
ok, selected, _, data, downloaded_tag = find_rc.call([ineligible, [release.call("v#{version}-rc.9"), release.call(rc_tag)]])
check.call('promotion resolves the real tag commit, follows release pages, and downloads the highest matching RC',
  ok && selected == "tag=#{rc_tag}\n" && data == bytes && downloaded_tag == rc_tag)
ok, selected, _, data, = find_rc.call([ineligible])
check.call('no eligible RC triggers the fallback without downloading an asset', ok && selected == "tag=\n" && data.nil?)
ok, selected, = find_rc.call([], api_error: true)
check.call('GitHub lookup failure does not select the build fallback', !ok && selected.nil?)
[
  ['modified tarball', sums, bytes + '!'],
  ['checksum naming a different file', sums.sub(asset, '../different.tgz'), bytes],
  ['extra checksum entry', sums + sums, bytes],
  ['missing checksum', nil, bytes]
].each do |label, checksums, payload|
  ok, selected, = find_rc.call([[release.call(rc_tag)]], checksums: checksums, download: payload)
  check.call("promotion rejects a #{label} without selecting the RC", !ok && selected.nil?)
end

Dir.mktmpdir do |temp|
  output, status = Open3.capture2e({ 'VERSION' => "#{version}-rc.10", 'REF' => 'main',
                                    'GITHUB_REPOSITORY' => repo, 'GITHUB_OUTPUT' => '/dev/stdout' },
    'bash', '-euc', "gh() { if [[ $1 == api ]]; then echo #{commit}; else return 1; fi; }\n#{candidate.fetch('check').fetch('steps').first.fetch('run')}")
  check.call('RC exports the final package version and the exact checked commit',
    status.success? && output == "commit=#{commit}\nversion=#{version}\n")

  artifacts = File.join(temp, 'trailcam-package')
  Dir.mkdir(artifacts)
  File.binwrite(File.join(artifacts, asset), bytes)
  rc_env = { 'RC_VERSION' => rc_tag.delete_prefix('v'), 'VERSION' => version, 'COMMIT' => commit,
             'GITHUB_REPOSITORY' => repo, 'RUNNER_TEMP' => temp, 'GITHUB_STEP_SUMMARY' => File.join(temp, 'summary') }
  rc_gh = <<~'SH'
    gh() {
      if [[ $1 == api ]]; then
        [[ $* == *"ref=refs/tags/v$RC_VERSION -f sha=$COMMIT" ]] || return 1
        printf 'tag-created\n'
      elif [[ $1 == release && $2 == create ]]; then
        [[ $3 == "v$RC_VERSION" && $4 == "trailcam-$VERSION.tgz" && $5 == SHA256SUMS && $* == *--verify-tag* && $* == *--prerelease* ]] || return 1
        sha256sum --check --strict "$5" >&2 || return 1
        cat "$4"
      else
        return 1
      fi
    }
  SH
  output, error, status = Open3.capture3(rc_env, 'bash', '-euc', rc_gh + candidate.fetch('publish').fetch('steps').last.fetch('run'), binmode: true)
  check.call('RC creation pins the tag to the built commit and uploads the final-version tarball with its checksum',
    status.success? && output == "tag-created\n".b + bytes && error.include?("#{asset}: OK"))

  env = { 'TAG' => "v#{version}", 'GITHUB_REPOSITORY' => repo, 'RUNNER_TEMP' => temp,
          'GITHUB_STEP_SUMMARY' => File.join(temp, 'summary') }
  gh = <<~'SH'
    gh() {
      if [[ $1 == release && $2 == upload ]]; then
        [[ $3 == "$TAG" && $4 == "trailcam-${TAG#v}.tgz" && $5 == SHA256SUMS ]] || return 1
        sha256sum --check --strict "$5" >&2 || return 1
        cat "$4"
      fi
    }
    npm() { exit 1; }
  SH
  output, error, status = Open3.capture3(env, 'bash', '-euc', gh + attach_step.fetch('run'), binmode: true)
  check.call('attachment uploads exactly the workflow tarball and checksum without contacting npm',
    status.success? && output == bytes && error.include?("#{asset}: OK"))
end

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
