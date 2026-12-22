"""Refuse a Windows suggestion engine that only runs on newer processors.

The published Windows builds of llama-cpp-python are compiled for whichever
machine built them. 0.3.30 to 0.3.33 and 0.3.38 use AVX-512 instructions, which
most laptops do not have: Windows ends the process at the first one. Nothing
about the version number says so, and a CI machine may well have AVX-512 and
pass every other check, so the pinned build is disassembled and looked at.

    python scripts/check_engine_portability.py
"""

import re
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

CONSTRAINTS = Path(__file__).parents[1] / "packaging" / "release-constraints.txt"
INDEX = "https://abetlen.github.io/llama-cpp-python/whl/cpu"
LIBRARY = "llama_cpp/lib/ggml-cpu.dll"
# The 512-bit registers and the mask registers exist only in AVX-512.
_AVX512 = re.compile(r"%zmm\d|%k[0-7]\b")


def avx512_instructions(disassembly: str) -> int:
    return sum(1 for line in disassembly.splitlines() if _AVX512.search(line))


def pinned_requirement() -> str:
    found = re.search(r"^llama-cpp-python==\S+$", CONSTRAINTS.read_text("utf-8"), re.M)
    if found is None:
        raise SystemExit("release-constraints.txt does not pin llama-cpp-python.")
    return found.group(0)


def main() -> int:
    requirement = pinned_requirement()
    with tempfile.TemporaryDirectory() as folder:
        subprocess.run(  # noqa: S603 - fixed arguments and a pinned requirement
            [sys.executable, "-m", "pip", "download", "--quiet", "--no-deps",
             "--only-binary", ":all:", "--platform", "win_amd64", "--dest", folder,
             "--extra-index-url", INDEX, requirement],
            check=True,
        )
        wheel = next(Path(folder).glob("*.whl"))
        with zipfile.ZipFile(wheel) as archive:
            library = Path(archive.extract(LIBRARY, folder))
        listing = subprocess.run(  # noqa: S603
            ["objdump", "-d", "--no-show-raw-insn", str(library)],  # noqa: S607
            check=True, capture_output=True, text=True,
        ).stdout
    if listing.count("\n") < 1000:
        print(f"{requirement}: the library could not be disassembled.")
        return 1
    found = avx512_instructions(listing)
    if found:
        print(f"{requirement}: the Windows build has {found} AVX-512 instructions, so it "
              "stops on most laptops. Pin a version whose build does not.")
        return 1
    print(f"{requirement}: the Windows build has no AVX-512 instructions.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
