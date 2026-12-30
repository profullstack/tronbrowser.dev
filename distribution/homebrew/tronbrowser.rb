# Homebrew formula for TronBrowser. Intended for a tap:
#   brew install profullstack/tap/tronbrowser
# Bump `version` + sha256 on each release (automate via submit-packages.yml).
class Tronbrowser < Formula
  desc "Open-source, privacy-first, AI-native browser (Ungoogled Chromium fork)"
  homepage "https://tronbrowser.dev"
  version "3.26.2"
  license "MIT"

  on_macos do
    url "https://github.com/profullstack/tronbrowser.dev/releases/download/v3.26.2/tronbrowser-macos.zip"
    sha256 "c1322101742816ae1c0448eea549903338bf9f58757aee27a2467da033517ece"
  end

  on_linux do
    url "https://github.com/profullstack/tronbrowser.dev/releases/download/v3.26.2/tronbrowser-linux-x64.tar.gz"
    sha256 "966399043b54b8492ceebec9421ee38008a0d8ecbf3763a8d6722ca90b67cb14"
  end

  def install
    libexec.install Dir["tronbrowser/*"]
    bin.install_symlink libexec/"tronbrowser"
    bin.install_symlink libexec/"tronbrowser" => "tron"
  end

  test do
    assert_match "0.1.0", shell_output("#{bin}/tron version")
  end
end
