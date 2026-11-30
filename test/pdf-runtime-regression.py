"""Parse authenticated synthetic HTTP PDFs. Requires dev tool pypdf.

Usage: python test/pdf-runtime-regression.py <isolated-fixture-output-dir>
No network or database access. This does not assess contract pagination cosmetics.
"""
import json
import sys
from pathlib import Path
from pypdf import PdfReader

output = Path(sys.argv[1]).resolve()
results = []
for name in ("contract", "invoice"):
    try:
        pdf = output / f"api-{name}.pdf"
        reader = PdfReader(pdf, strict=True)
        assert reader.pages, "No PDF pages"
        text = "\n".join(page.extract_text() or "" for page in reader.pages)
        for phrase in ("CÔNG TY GIẢ LẬP KIỂM THỬ", "Trần Giả Lập"):
            assert phrase in text, f"Unicode phrase missing: {phrase}"
        if name == "invoice":
            assert "110.000 VND" in text, "Approved invoice total missing"
            assert "121.000" not in text, "VAT was applied twice"
            assert "100.000 VND" in text and "10.000 VND" in text
            assert "0000001234" in text and "SYNTHETIC BENEFICIARY" in text
        (output / f"api-{name}-text.txt").write_text(text, encoding="utf-8")
        results.append({"name": name, "status": "PASS", "pages": len(reader.pages), "unicode": "preserved"})
    except Exception as error:
        results.append({"name": name, "status": "FAIL", "error": str(error)})
(output / "pdf-parsing.json").write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
print(json.dumps(results, ensure_ascii=False))
sys.exit(1 if any(r["status"] == "FAIL" for r in results) else 0)
