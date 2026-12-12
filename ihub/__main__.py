"""`python -m ihub` is equivalent to the `ihub` command."""

from __future__ import annotations

from ihub.cli.main import main

if __name__ == "__main__":
    raise SystemExit(main())
