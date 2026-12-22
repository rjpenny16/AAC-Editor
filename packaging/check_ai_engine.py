"""Exit 0 when the installed suggestion engine is the version this app uses.

launch.bat and launch.sh call this instead of importing the engine: a build
this computer cannot run ends the Python that imports it. The version is the
one the installer is built with (release-constraints.txt). Another one may be
compiled for processors most laptops do not have, so it is replaced.
"""

import re
import sys
from importlib import metadata
from pathlib import Path
from typing import Optional

CONSTRAINTS = Path(__file__).with_name("release-constraints.txt")


def pinned_version() -> str:
    found = re.search(r"^llama-cpp-python==(\S+)$", CONSTRAINTS.read_text("utf-8"), re.M)
    if found is None:
        raise SystemExit("release-constraints.txt does not pin llama-cpp-python.")
    return found.group(1)


def installed_version() -> Optional[str]:
    try:
        return metadata.version("llama-cpp-python")
    except metadata.PackageNotFoundError:
        return None


def main() -> int:
    return 0 if installed_version() == pinned_version() else 1


if __name__ == "__main__":
    sys.exit(main())
