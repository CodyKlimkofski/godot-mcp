require "language/node"

class GodotMcp < Formula
  desc "Zero-setup Godot 4.x MCP server for authoring and playtesting"
  homepage "https://github.com/CodyKlimkofski/godot-mcp"
  url "https://registry.npmjs.org/@codyklim/godot-mcp/-/godot-mcp-0.1.2.tgz"
  sha256 "ab89c85aee4eaf60a9b4bc041c42b7d7d08c0bd8aec399b1a19a9b18d04ad36b"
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
