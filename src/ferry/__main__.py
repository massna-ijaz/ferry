"""`python -m ferry` is the same as `ferry`, for computers that do not find the command."""

import sys

from .cli import main

sys.exit(main())
