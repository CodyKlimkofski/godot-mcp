require "language/node"

class GodotMcp < Formula
  desc "Zero-setup Godot 4.x MCP server for authoring and playtesting"
  homepage "https://github.com/CodyKlimkofski/godot-mcp"
  url "https://registry.npmjs.org/@codyklim/godot-mcp/-/godot-mcp-0.3.0.tgz"
  sha256 "db49e4301d1f617bc1fa26b1e5a5eb0c4c102852d4896bfda77c86042e29d23b"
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
