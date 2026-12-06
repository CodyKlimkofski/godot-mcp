require "language/node"

class GodotMcp < Formula
  desc "Zero-setup Godot 4.x MCP server for authoring and playtesting"
  homepage "https://github.com/CodyKlimkofski/godot-mcp"
  url "https://registry.npmjs.org/@codyklim/godot-mcp/-/godot-mcp-0.1.0.tgz"
  sha256 "72bb13dc3d65ed740a10def3946775db14652168d65cfa01383c241a37467678"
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
