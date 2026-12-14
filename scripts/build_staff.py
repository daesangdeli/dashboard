"""일반용 대시보드(staff.html)를 경영자용(index.html)에서 만듭니다.

화면은 index.html만 고치고, GitHub에 올리기 전에 이 스크립트를 실행하세요.
    python scripts/build_staff.py
index.html의  const EDITION = 'admin';  한 줄만 'staff'로 바꿔 staff.html로 저장합니다.
(일반용에서 숨길 메뉴·시트는 index.html의 STAFF_SHEETS / .ed-staff CSS, 실제 차단은 Apps Script 게이트웨이)
"""
import pathlib
import sys

root = pathlib.Path(__file__).resolve().parent.parent
src = (root / "index.html").read_text(encoding="utf-8")
marker = "const EDITION = 'admin';"
if src.count(marker) != 1:
    sys.exit("index.html에서 EDITION 줄을 정확히 하나 찾지 못했습니다: " + marker)
out = src.replace(marker, "const EDITION = 'staff';  /* 자동 생성: scripts/build_staff.py — 직접 고치지 마세요 */")
(root / "staff.html").write_text(out, encoding="utf-8", newline="")
print("staff.html 생성 완료 (" + str(len(out)) + " bytes)")
