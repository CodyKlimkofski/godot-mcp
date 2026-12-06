require "language/node"

class GodotMcp < Formula
  desc "Zero-setup Godot 4.x MCP server for scene authoring, cached API docs, diagnostics, and deterministic game playtesting"
  homepage "https://github.com/CodyKlimkofski/godot-mcp"
  # Placeholder tarball URL and SHA-256: replace with the published npm tarball
  # URL and SHA-256 printed by .github/workflows/release.yml when cutting a release tag.
  url "https://registry.npmjs.org/godot-mcp/-/godot-mcp-0.1.0.tgz"
  sha256 "0000000000000000000000000000000000000000000000000000000000000000"
  license "MIT"

  depends_on "node"

  def install
    system "npm", "install", *Language::Node.std_npm_install_args(libexec)
    bin.install_symlink Dir["#{libexec}/bin/*"]
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/godot-mcp --version")
  end
end
