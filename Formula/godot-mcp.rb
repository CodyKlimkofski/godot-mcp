require "language/node"

class GodotMcp < Formula
  desc "Zero-setup Godot 4.x MCP server for authoring and playtesting"
  homepage "https://github.com/CodyKlimkofski/godot-mcp"
  url "https://registry.npmjs.org/@codyklim/godot-mcp/-/godot-mcp-0.4.0.tgz"
  sha256 "f4a0dc1f5feb5af19c36a82c31a8f73872ff17111a1ff25ead5e109690a77973"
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
