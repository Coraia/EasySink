"""Small synthetic PDFs for the real digital import path."""

from textwrap import wrap

BEFORE = [
    "The patient researchers examined the entire collection of samples",
    "and wrote careful notes before sending the remaining material",
]
AFTER = "to the laboratory for a second round of testing. The report arrived the following week."


def pdf_fixture(case):
    pages = []
    if case == "literal-spaces":
        pages.append([(72, 650, 11, "Some words  have two spaces.")])
    elif case == "line-break":
        rows = []
        for i, (left, right) in enumerate((
            ("Before the next trial the researchers carefully p", "repared the instruments."),
            ("For the next trial the researchers noted where the locatio", "n was marked on the map."),
            ("Before the next trial the researchers checked that diffe", "rent samples were collected."),
            ("Before the next trial the researchers said all the record", "s were reviewed."),
            ("The research team stored the small instruments in", "side pockets, not in the main compartment."),
        )):
            y = 650 - i * 70
            rows.extend([(72, y, 11, left), (72, y - 15, 11, right)])
        pages.append(rows)
    elif case == "annotation-pending":
        passage = (
            "The surveyors followed the contour of the coast beyond the headland until they reached the sheltered "
            "inlet, where a narrow channel cut through the marsh and opened into a basin. They took soundings from "
            "the boat and recorded the results in a ledger, taking particular care to account for the tide and the "
            "unusually strong current. The position of each marker was checked from the ridge before the team "
            "returned to camp, since the light was already failing and the route inland was difficult to follow. "
            "By morning the wind had dropped, and the crew could compare the observations with the charts from "
            "the previous expedition. A small discrepancy in the measurements was the first indication that the "
            "seabed had shifted during the winter storms."
        )
        for number in range(1, 4):
            rows = [(56, 759, 9, "COASTAL SURVEY FIELD REPORT"),
                    (300, 26, 9, str(number))]
            for paragraph in range(4):
                rows.extend((56, 719 - paragraph * 164 - line * 14, 11, text)
                            for line, text in enumerate(wrap(passage, width=92)))
            pages.append(rows)
    elif case == "footnote-jump":
        opening = "Opening discussion cites Calvin"
        filler = " ".join(
            f"Section {i:02d} traces the doctrine of the Mediator across Reformed dogmatics and historical creeds."
            for i in range(1, 22)
        )
        closing = "Closing discussion cites Bavinck"
        lines = wrap(f"{opening}18. {filler} {closing}19.", width=86)
        rows = [(56, 758, 9, "SYSTEMATIC THEOLOGY")]
        for idx, text in enumerate(lines):
            y = 710 - idx * 14
            if "Calvin18." in text:
                before, after = text.split("18", 1)
                rows.append((56, y, 11, before))
                rows.append((56 + len(before) * 5.6, y + 4, 7, "18"))
                rows.append((56 + len(before) * 5.6 + 9, y, 11, after))
            elif "Bavinck19." in text:
                before, after = text.split("19", 1)
                rows.append((56, y, 11, before))
                rows.append((56 + len(before) * 5.6, y + 4, 7, "19"))
                rows.append((56 + len(before) * 5.6 + 9, y, 11, after))
            else:
                rows.append((56, y, 11, text))
        rows.extend([
            (56, 86, 7, "18"),
            (66, 82, 11, " Inst. Bk. II, XVI, 8."),
            (56, 72, 7, "19"),
            (66, 68, 11, " Geref. Dogm. III, p. 547."),
            (300, 24, 9, "375"),
        ])
        pages.append(rows)
    elif case == "cross-page-selection":
        p1_sentences = [
            f"Page one section {i:02d} examines how historical theology traces continuity across chapters."
            for i in range(1, 5)
        ]
        p1_lines = wrap(" ".join(p1_sentences) + " Opening cites Calvin18. The opening clause continues", width=86)
        rows1 = [(56, 758, 9, "SYSTEMATIC THEOLOGY")]
        for idx, text in enumerate(p1_lines):
            y = 710 - idx * 14
            if "Calvin18." in text:
                before, after = text.split("18", 1)
                x18 = 56 + len(before) * 5.0
                rows1.append((56, y, 11, before))
                rows1.append((x18, y + 4, 7, "18"))
                rows1.append((x18 + 9, y, 11, after))
            else:
                rows1.append((56, y, 11, text))
        rows1.extend([
            (56, 86, 7, "18"),
            (66, 82, 11, " Inst. Bk. II, XVI, 8."),
            (300, 24, 9, "380"),
        ])
        pages.append(rows1)

        p2_sentences = [
            f"across page two section {i:02d} with clear analytical prose for reading."
            if i == 1
            else f"Page two section {i:02d} elaborates the argument with careful textual precision."
            for i in range(1, 8)
        ]
        p2_lines = wrap(" ".join(p2_sentences) + " Closing cites Bavinck19. The closing clause ends", width=86)
        rows2 = [(56, 758, 9, "SYSTEMATIC THEOLOGY")]
        for idx, text in enumerate(p2_lines):
            y = 710 - idx * 14
            if "Bavinck19." in text:
                before, after = text.split("19", 1)
                x19 = 56 + len(before) * 5.0
                rows2.append((56, y, 11, before))
                rows2.append((x19, y + 4, 7, "19"))
                rows2.append((x19 + 9, y, 11, after))
            else:
                rows2.append((56, y, 11, text))
        rows2.extend([
            (56, 86, 7, "19"),
            (66, 82, 11, " Geref. Dogm. III, p. 547."),
            (300, 24, 9, "381"),
        ])
        pages.append(rows2)

        p3_sentences = [
            f"Page three section {i:02d} carries the final discussion forward into the concluding spread."
            for i in range(1, 8)
        ]
        p3_lines = wrap(" ".join(p3_sentences), width=86)
        rows3 = [(56, 758, 9, "SYSTEMATIC THEOLOGY")]
        rows3.extend((56, 710 - idx * 14, 11, text) for idx, text in enumerate(p3_lines))
        rows3.append((300, 24, 9, "382"))
        pages.append(rows3)
    elif case == "long-paragraph":
        sentences = [
            f"Sentence {i:02d} records how the union of the Logos with human nature remained intact across the passage of the treatise."
            for i in range(1, 24)
        ]
        lines = wrap(" ".join(sentences), width=86)
        pages.append([(56, 730 - idx * 14, 11, text) for idx, text in enumerate(lines)])
    elif case == "annotation-feedback":
        rows = []
        for i in range(12):
            y = 740 - i * 58
            word = "conviction" if i == 0 else "unaided" if i == 11 else "discussion"
            rows.extend([
                (72, y, 11, f"The researchers considered the {word} of their team"),
                (72, y - 14, 11, "and examined the entire collection of samples before"),
                (72, y - 28, 11, "sending the remaining material to the laboratory."),
            ])
        pages.append(rows)
    else:
        count = 9 if case == "range-edge" else 3
        for n in range(1, count + 1):
            rows = [(72, 760, 9, "ODD ARCHIVE" if n % 2 else "EVEN ARCHIVE")]
            if n > 1:
                rows.append((72, 727, 11, AFTER))
            if n < count:
                rows.extend([(72, 132, 11, BEFORE[0]), (72, 117, 11, BEFORE[1])])
            rows += [(72, 54, 9, "1. The original records are kept on site." if n == 1 else "RESEARCH DIVISION COPY"),
                     (302, 20, 9, str(n))]
            pages.append(rows)

    objects = [b"<< /Type /Catalog /Pages 2 0 R >>", b"",
               b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
    kids = []
    word_spacing = "-1.4 Tw " if case == "literal-spaces" else ""
    for page_idx, rows in enumerate(pages):
        extra = "56 104 m 200 104 l S\n" if (case == "footnote-jump" or (case == "cross-page-selection" and page_idx < 2)) else ""
        stream = (extra + "\n".join(f"BT /F1 {size} Tf {word_spacing}1 0 0 1 {x} {y} Tm ({s}) Tj ET" for x, y, size, s in rows)).encode()
        index = len(objects) + 1
        kids.append(f"{index} 0 R")
        objects.extend([
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents {index + 1} 0 R >>".encode(),
            f"<< /Length {len(stream)} >>\nstream\n".encode() + stream + b"\nendstream",
        ])
    objects[1] = f'<< /Type /Pages /Count {len(pages)} /Kids [{" ".join(kids)}] >>'.encode()
    result, offsets = bytearray(b"%PDF-1.4\n"), []
    for i, obj in enumerate(objects, 1):
        offsets.append(len(result))
        result.extend(f"{i} 0 obj\n".encode() + obj + b"\nendobj\n")
    start = len(result)
    result.extend(f"xref\n0 {len(offsets) + 1}\n0000000000 65535 f \n".encode())
    result.extend(b"".join(f"{offset:010d} 00000 n \n".encode() for offset in offsets))
    result.extend(f"trailer\n<< /Size {len(offsets) + 1} /Root 1 0 R >>\nstartxref\n{start}\n%%EOF\n".encode())
    return bytes(result)
