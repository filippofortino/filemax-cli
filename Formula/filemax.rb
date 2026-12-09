# The release workflow rewrites url and sha256 on every tag.
class Filemax < Formula
  desc "Send and receive files with Filemax from the terminal"
  homepage "https://github.com/filippofortino/filemax-cli"
  url "https://github.com/filippofortino/filemax-cli/releases/download/v0.2.0/filemax-cli-0.2.0.tgz"
  sha256 "2cdd80e8b21181bd7cf114e489ff53f7d35b0ec5537e767a8be2e3a04cc59362"

  depends_on "node"

  def install
    system "npm", "install", *std_npm_args
    bin.install_symlink libexec.glob("bin/*")
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/filemax --version")
  end
end
