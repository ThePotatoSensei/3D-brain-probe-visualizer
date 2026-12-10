"""Command line entry point: `brainviz` or `python -m brainviz`."""

from __future__ import annotations

import argparse


def main(argv=None):
    parser = argparse.ArgumentParser(prog="brainviz", description="3D brain probe visualizer server")
    parser.add_argument("--host", default="127.0.0.1",
                        help="Address to listen on. Use 0.0.0.0 to open the page from other devices.")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--cache", default=None,
                        help="Cache folder for downloaded data (default: $BRAINVIZ_CACHE or ~/.brainviz)")
    args = parser.parse_args(argv)

    import uvicorn

    from .app import create_app

    app = create_app(args.cache)
    print(f"brainviz: cache folder {app.state.bv.config.cache_dir}")
    print(f"brainviz: open http://{'localhost' if args.host in ('127.0.0.1', '0.0.0.0') else args.host}:{args.port}")
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
