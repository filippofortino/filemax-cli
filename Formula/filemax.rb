# The release workflow rewrites url and sha256 on every tag.
class Filemax < Formula
  desc "Send and receive files with Filemax from the terminal"
  homepage "https://github.com/filippofortino/filemax-cli"
  url "https://github.com/filippofortino/filemax-cli/releases/download/v0.1.0/filemax-cli-0.1.0.tgz"
  sha256 "e078140ce03170351dd6382dd5462fe255261325e05b946ce5ebc327bb884267"

  depends_on "node"

  def install
    system "npm", "install", *std_npm_args
    bin.install_symlink libexec.glob("bin/*")
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/filemax --version")
  end
end
