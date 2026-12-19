# The Linux machine of a bot: one image, and a fresh machine from it for every command.
#
# Everything comes from Debian and gets its security fixes when the image is built again. What is not in
# Debian is named with its version. The machine has no network, so what a bot may need has to be here.
FROM debian:trixie-slim@sha256:353279db7fe205451ab3aaf24621c31ce51c344b72fc8a1e9e8003dc03833747

ENV LANG=C.UTF-8 PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 MPLBACKEND=Agg HOME=/tmp

RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ca-certificates curl file git jq less procps ripgrep sqlite3 unzip xz-utils zip \
      python3 python3-pip python3-docx python3-lxml python3-matplotlib python3-openpyxl python3-pandas \
      python3-pil python3-pypdf python3-reportlab python3-bs4 python3-yaml \
      python3-xlsxwriter python3-typing-extensions \
      nodejs \
      libreoffice-calc libreoffice-impress libreoffice-writer pandoc poppler-utils qpdf \
      tesseract-ocr tesseract-ocr-eng tesseract-ocr-ukr \
      chromium xvfb ffmpeg imagemagick \
      fonts-dejavu-core fonts-liberation fonts-noto-core fonts-noto-color-emoji \
 && pip install --break-system-packages --no-cache-dir --no-deps python-pptx==1.0.2 \
 && rm -rf /var/lib/apt/lists/* \
 && find / -xdev -type f -perm /6000 -exec chmod a-s {} +

# As it comes, matplotlib writes letters other than Latin into a PDF as drawings: seen, but not found or copied.
RUN printf 'backend: Agg\npdf.fonttype: 42\n' > /etc/matplotlibrc
ENV MATPLOTLIBRC=/etc/matplotlibrc

RUN useradd --uid 1000 --no-create-home bot && mkdir /box && chown bot /box
USER bot
WORKDIR /box
