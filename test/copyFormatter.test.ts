import { assert } from "chai";
import {
  formatBoxesForCopy,
  formatFormulaBoxForCopy,
  formatFormulaForCopy,
  formatTableBoxForCopy,
} from "../src/modules/copyFormatter";
import { normalizedBoxes } from "./domainFixtures";

describe("copyFormatter", function () {
  it("uses display delimiters for Middle JSON equations without doubling existing math", function () {
    for (const type of ["equation", "formula"]) {
      const box = { ...normalizedBoxes[0], type, formula: "$$ a+b $$" };
      assert.equal(formatBoxesForCopy([box]), "$$\na+b\n$$");
      assert.equal(
        formatFormulaBoxForCopy(
          { ...box, formula: "$a$ + $b$" },
          "with-dollar",
        ),
        "$a$ + $b$",
      );
    }
  });

  it("preserves merged columns and equations in legacy HTML-in-Markdown boxes", function () {
    const html =
      '<table><tr><th rowspan="2">A</th><td colspan="2"><eq>x_1 \\cdot 2</eq></td></tr><tr><td>B</td><td>50%</td></tr></table>';
    const box = {
      ...normalizedBoxes[0],
      type: "table",
      markdown: html + "\nCaption",
      tableFormats: { html, markdown: html },
    };
    const markdown =
      "| A | $x_1 \\cdot 2$ |  |\n| --- | --- | --- |\n|  | B | 50% |";
    assert.equal(formatTableBoxForCopy(box, "markdown"), markdown);
    assert.equal(formatBoxesForCopy([box]), markdown + "\nCaption");
    assert.equal(
      formatTableBoxForCopy(box, "tsv"),
      "A\t$x_1 \\cdot 2$\t\n\tB\t50%",
    );
    assert.include(
      formatTableBoxForCopy(box, "latex"),
      "\\multicolumn{2}{c}{$x_1 \\cdot 2$}",
    );
    assert.include(formatTableBoxForCopy(box, "latex"), " & B & 50\\%");
    assert.equal(formatTableBoxForCopy(box, "html"), html);
  });

  it("keeps invalid entities and nested tables in their original cells", function () {
    const html =
      "<table><tr><td><table><tr><td>inside</td></tr></table></td><td>&#9999999; &#xd800; &#x41; <eq>a < b</eq></td></tr></table>";
    assert.equal(
      formatTableBoxForCopy({ ...normalizedBoxes[0], markdown: html }, "tsv"),
      "inside\t&#9999999; &#xd800; A $a < b$",
    );
  });

  it("preserves escaped pipes in Markdown table cells", function () {
    const markdown = "| a\\|b | c |\n| --- | --- |\n| x | y |";
    assert.equal(
      formatTableBoxForCopy({ ...normalizedBoxes[0], markdown }, "tsv"),
      "a|b\tc\nx\ty",
    );
  });

  it("copies one text box as markdown", function () {
    assert.equal(formatBoxesForCopy([normalizedBoxes[1]]), "Second paragraph");
  });

  it("merges selected boxes by rawIndex", function () {
    assert.equal(
      formatBoxesForCopy([normalizedBoxes[2], normalizedBoxes[0]]),
      "First paragraph\n\n$$\nE=mc^2\n$$",
    );
  });

  it("wraps selected interline equation boxes with display dollars", function () {
    assert.equal(
      formatBoxesForCopy([
        {
          rawIndex: 0,
          page: 1,
          type: "interline_equation",
          bbox: { x: 0, y: 0, width: 1, height: 1 },
          markdown: "E=mc^2",
          formula: "E=mc^2",
        },
      ]),
      "$$\nE=mc^2\n$$",
    );
  });

  it("wraps selected equation_interline boxes with display dollars", function () {
    assert.equal(
      formatBoxesForCopy([
        {
          rawIndex: 0,
          page: 1,
          type: "equation_interline",
          bbox: { x: 0, y: 0, width: 1, height: 1 },
          markdown: "E=mc^2",
          formula: "E=mc^2",
        },
      ]),
      "$$\nE=mc^2\n$$",
    );
  });

  it("copies formula with dollars", function () {
    assert.equal(formatFormulaForCopy("E=mc^2", "with-dollar"), "$E=mc^2$");
  });

  it("copies formula without dollars", function () {
    assert.equal(formatFormulaForCopy("E=mc^2", "without-dollar"), "E=mc^2");
  });

  it("copies an interline equation formula box with display dollars", function () {
    assert.equal(
      formatFormulaBoxForCopy(
        {
          rawIndex: 0,
          page: 1,
          type: "interline_equation",
          bbox: { x: 0, y: 0, width: 1, height: 1 },
          markdown: "E=mc^2",
          formula: "E=mc^2",
        },
        "with-dollar",
      ),
      "$$\nE=mc^2\n$$",
    );
  });

  it("formats table boxes by requested copy format", function () {
    const tableBox = {
      rawIndex: 0,
      page: 1,
      type: "table",
      bbox: { x: 0, y: 0, width: 1, height: 1 },
      markdown: "| A | B |\n| - | - |\n| 1 | 2 |",
      formula: null,
      tableFormats: {
        latex: "\\begin{tabular}{cc}A&B\\\\1&2\\end{tabular}",
        html: "<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>",
      },
    };

    assert.equal(
      formatTableBoxForCopy(tableBox, "latex"),
      "\\begin{tabular}{cc}A&B\\\\1&2\\end{tabular}",
    );
    assert.equal(
      formatTableBoxForCopy(tableBox, "markdown"),
      "| A | B |\n| - | - |\n| 1 | 2 |",
    );
    assert.equal(
      formatTableBoxForCopy(tableBox, "html"),
      "<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>",
    );
    assert.equal(formatTableBoxForCopy(tableBox, "tsv"), "A\tB\n1\t2");
  });

  it("derives table copy formats from MinerU html", function () {
    const tableBox = {
      rawIndex: 0,
      page: 1,
      type: "table",
      bbox: { x: 0, y: 0, width: 1, height: 1 },
      markdown: "",
      formula: null,
      tableFormats: {
        html: "<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>",
      },
    };

    assert.equal(
      formatTableBoxForCopy(tableBox, "markdown"),
      "| A | B |\n| --- | --- |\n| 1 | 2 |",
    );
    assert.equal(formatTableBoxForCopy(tableBox, "tsv"), "A\tB\n1\t2");
    assert.equal(
      formatTableBoxForCopy(tableBox, "latex"),
      "\\begin{tabular}{cc}\nA & B \\\\\n1 & 2\n\\end{tabular}",
    );
  });
});
