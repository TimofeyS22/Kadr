"""Run the stock SW-A-22 scenario on next with the same hint settings as on live."""
import sys
from pathlib import Path

source = Path('e2e/qa-media-backup.spec.ts').read_text()
before, target = source.split("// The owner's iPhone, 2026-11-23", maxsplit=1)
assert target.count('  });\n') == 2
assert target.count("  let file = '';\n") == 1
target = target.replace("  let file = '';\n", """  const stageHints = () => {
    localStorage.setItem('next:kadr.tips', '99');
    localStorage.setItem('next:kadr.iosFormatCard.v1', '1');
    localStorage.setItem('next:kadr.hint.move', '1');
    localStorage.setItem('next:kadr.undoMoved.v1', '1');
    localStorage.setItem('next:kadr.locale', 'en');
  };
  let file = '';
""")
target = target.replace('  });\n', '  }, stageHints);\n')
Path(sys.argv[1]).write_text(before + "// The owner's iPhone, 2026-11-23" + target)
