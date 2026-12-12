"""The ihub Python package (PyPI distribution ``inkandcoin-ihub``).

Single namespace: every module lives under ``ihub.*`` so installing into
site-packages never adds top-level ``cli/`` / ``server/`` / ``web/``
directories that other distributions are likely to collide with.

``__version__`` below is the single source of truth: ``pyproject.toml`` reads it
via ``[tool.hatch.version] path = "ihub/__init__.py"``, runtime uses
``ihub.__version__``. Bump the version here only.
"""

__version__ = "0.1.0"

__all__ = ["__version__"]
