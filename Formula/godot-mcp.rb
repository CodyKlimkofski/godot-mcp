require "language/node"

class GodotMcp < Formula
  desc "Zero-setup Godot 4.x MCP server for authoring and playtesting"
  homepage "https://github.com/CodyKlimkofski/godot-mcp"
  url "https://registry.npmjs.org/@codyklim/godot-mcp/-/godot-mcp-0.2.0.tgz"
  sha256 "141239136cfaf0d04c4f2d08baea27848230612922da74372739328c0f5fd337"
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
