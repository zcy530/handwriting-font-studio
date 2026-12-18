# 笔迹工坊 · Handwriting Font Studio

在电脑上运行一个本地网页，用 iPad 和 Apple Pencil 直接写汉字、英文字母、数字和标点。每个字的笔迹自动传回电脑，支持实时预览和导出 TrueType 字体，不需要切图。

## 运行

下载并解压源码，在项目根目录打开终端。建议使用 Python 3.11–3.13。

**macOS / Linux**

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python server.py
```

**Windows PowerShell**

```powershell
py -3 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe server.py
```

1. 电脑访问 `http://127.0.0.1:8765`，点「扫码连接」。iPad 连同一 Wi-Fi，扫码或在 Safari 打开终端打印的局域网地址。二维码由你自己的电脑生成。
2. 先试写几个字，等同步提示成功，再点「生成字体」→「纯亲笔轻量版」。下载 `.ttf` 即可试用；iPad 也可以用自己生成的 `.mobileconfig` 安装。打开导出目录的按钮仅适用于 macOS。
3. 在终端按 `Ctrl+C` 停止。再次启动时，保留同目录的 `data/` 即可继续写。

**只在可信的家庭局域网运行。** 默认监听所有网络接口，使用 HTTP，没有用户登录或访问隔离。同一网络中能连到该端口的人也能读写字稿。不要部署到公网、开放端口转发或在公共 Wi-Fi 运行。扫码不通时请确认两台设备可以互访，必要时手动输入电脑的 Wi-Fi 地址及端口。

## 数据和授权

- `data/glyphs/` 是笔顺与压感原稿，`data/dataset/` 是导出的字图，`output/` 是生成的字体和描述文件。请自行备份，不要把这些目录上传到公开仓库。
- 默认只编译亲笔字符。可选的合并模式需要自行放入允许修改的 TrueType 轮廓 `.ttf` 到 `base_fonts/` 并刷新页面。合并不等于 AI 生成；未书写的字符由底库提供，使用或分发须遵守底库许可。
- 本项目仅包含写字网页与本地编译器，不含作者笔迹、字体、模型权重或训练脚本。视频中的 AI 扩字是独立步骤，可参考 [FontDiffuser](https://github.com/yeungchenwa/FontDiffuser) 或 [MLX 实现](https://github.com/charlie5188/fontdiffuser-mlx)，分别核对代码、权重、训练数据和字体的使用条件。

源码采用 [MIT 许可证](LICENSE)。
