/**
 * QTI 2.1 fixtures (Pass 13).
 *
 * Written out as real files rather than built by a helper, because the point of
 * them is to be what another system would actually produce: namespaced, with
 * the schema location, with the response-processing template URLs, and with the
 * untidy details (a prompt inside the interaction, `<p>` around the stem,
 * identifiers that are not letters) that a generator would smooth away.
 *
 * Nothing here is executed and nothing here is fetched: they are strings.
 */

const ITEM_ATTRS =
  'xmlns="http://www.imsglobal.org/xsd/imsqti_v2p1" ' +
  'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ' +
  'xsi:schemaLocation="http://www.imsglobal.org/xsd/imsqti_v2p1 ' +
  'http://www.imsglobal.org/xsd/qti/qtiv2p1/imsqti_v2p1.xsd"';

const RP = 'http://www.imsglobal.org/question/qti_v2p1/rptemplates/';

/** A single-answer multiple choice, the commonest item in any package. */
export const QTI_CHOICE_ITEM = `<?xml version="1.0" encoding="UTF-8"?>
<assessmentItem ${ITEM_ATTRS} identifier="Q-CAPITAL" title="Capital of India" adaptive="false" timeDependent="false">
  <responseDeclaration identifier="RESPONSE" cardinality="single" baseType="identifier">
    <correctResponse>
      <value>ChoiceA</value>
    </correctResponse>
  </responseDeclaration>
  <outcomeDeclaration identifier="SCORE" cardinality="single" baseType="float">
    <defaultValue><value>0</value></defaultValue>
  </outcomeDeclaration>
  <outcomeDeclaration identifier="MAXSCORE" cardinality="single" baseType="float">
    <defaultValue><value>4</value></defaultValue>
  </outcomeDeclaration>
  <itemBody>
    <p>What is the capital of <em>India</em>?</p>
    <choiceInteraction responseIdentifier="RESPONSE" shuffle="true" maxChoices="1">
      <prompt>Choose one answer.</prompt>
      <simpleChoice identifier="ChoiceA">Delhi</simpleChoice>
      <simpleChoice identifier="ChoiceB">Mumbai</simpleChoice>
      <simpleChoice identifier="ChoiceC">Kolkata</simpleChoice>
      <simpleChoice identifier="ChoiceD">Chennai</simpleChoice>
    </choiceInteraction>
  </itemBody>
  <responseProcessing template="${RP}match_correct"/>
</assessmentItem>
`;

/** Several correct answers: cardinality multiple. */
export const QTI_MULTI_ITEM = `<?xml version="1.0" encoding="UTF-8"?>
<assessmentItem ${ITEM_ATTRS} identifier="Q-NOBLE" title="Noble gases" adaptive="false" timeDependent="false">
  <responseDeclaration identifier="RESPONSE" cardinality="multiple" baseType="identifier">
    <correctResponse>
      <value>B</value>
      <value>D</value>
    </correctResponse>
  </responseDeclaration>
  <outcomeDeclaration identifier="MAXSCORE" cardinality="single" baseType="float">
    <defaultValue><value>4</value></defaultValue>
  </outcomeDeclaration>
  <outcomeDeclaration identifier="PORTAL_NEGATIVE_MARKS" cardinality="single" baseType="float">
    <defaultValue><value>2</value></defaultValue>
  </outcomeDeclaration>
  <itemBody>
    <p>Which of these are noble gases?</p>
    <choiceInteraction responseIdentifier="RESPONSE" shuffle="false" maxChoices="0">
      <simpleChoice identifier="A">Hydrogen</simpleChoice>
      <simpleChoice identifier="B">Helium</simpleChoice>
      <simpleChoice identifier="C">Lithium</simpleChoice>
      <simpleChoice identifier="D">Neon</simpleChoice>
    </choiceInteraction>
  </itemBody>
  <responseProcessing template="${RP}match_correct"/>
</assessmentItem>
`;

/** Two choices reading True and False: inferred as true_false with no label. */
export const QTI_TRUE_FALSE_ITEM = `<?xml version="1.0" encoding="UTF-8"?>
<assessmentItem ${ITEM_ATTRS} identifier="Q-BOIL" title="Boiling point" adaptive="false" timeDependent="false">
  <responseDeclaration identifier="RESPONSE" cardinality="single" baseType="identifier">
    <correctResponse><value>T</value></correctResponse>
  </responseDeclaration>
  <outcomeDeclaration identifier="MAXSCORE" cardinality="single" baseType="float">
    <defaultValue><value>1</value></defaultValue>
  </outcomeDeclaration>
  <itemBody>
    <p>Water boils at 100 degrees Celsius at sea level.</p>
    <choiceInteraction responseIdentifier="RESPONSE" shuffle="false" maxChoices="1">
      <simpleChoice identifier="T">True</simpleChoice>
      <simpleChoice identifier="F">False</simpleChoice>
    </choiceInteraction>
  </itemBody>
  <responseProcessing template="${RP}match_correct"/>
</assessmentItem>
`;

/** A numeric entry with a tolerance written into its response processing. */
export const QTI_NUMERIC_ITEM = `<?xml version="1.0" encoding="UTF-8"?>
<assessmentItem ${ITEM_ATTRS} identifier="Q-GRAVITY" title="Acceleration due to gravity" label="portal:type=numeric;unit=m/s2" adaptive="false" timeDependent="false">
  <responseDeclaration identifier="RESPONSE" cardinality="single" baseType="float">
    <correctResponse><value>9.8</value></correctResponse>
  </responseDeclaration>
  <outcomeDeclaration identifier="MAXSCORE" cardinality="single" baseType="float">
    <defaultValue><value>3</value></defaultValue>
  </outcomeDeclaration>
  <itemBody>
    <p>What is the acceleration due to gravity, in m/s2?</p>
    <textEntryInteraction responseIdentifier="RESPONSE" expectedLength="6"/>
  </itemBody>
  <responseProcessing>
    <responseCondition>
      <responseIf>
        <equal toleranceMode="absolute" tolerance="0.1 0.1" includeLowerBound="true" includeUpperBound="true">
          <variable identifier="RESPONSE"/>
          <correct identifier="RESPONSE"/>
        </equal>
        <setOutcomeValue identifier="SCORE"><baseValue baseType="float">3</baseValue></setOutcomeValue>
      </responseIf>
      <responseElse>
        <setOutcomeValue identifier="SCORE"><baseValue baseType="float">0</baseValue></setOutcomeValue>
      </responseElse>
    </responseCondition>
  </responseProcessing>
</assessmentItem>
`;

/** An ordering item. QTI calls the correct sequence an `ordered` cardinality. */
export const QTI_ORDER_ITEM = `<?xml version="1.0" encoding="UTF-8"?>
<assessmentItem ${ITEM_ATTRS} identifier="Q-MITOSIS" title="Stages of mitosis" adaptive="false" timeDependent="false">
  <responseDeclaration identifier="RESPONSE" cardinality="ordered" baseType="identifier">
    <correctResponse>
      <value>Pro</value>
      <value>Meta</value>
      <value>Ana</value>
      <value>Telo</value>
    </correctResponse>
  </responseDeclaration>
  <outcomeDeclaration identifier="MAXSCORE" cardinality="single" baseType="float">
    <defaultValue><value>4</value></defaultValue>
  </outcomeDeclaration>
  <itemBody>
    <p>Put the stages of mitosis into the correct order.</p>
    <orderInteraction responseIdentifier="RESPONSE" shuffle="true">
      <simpleChoice identifier="Ana">Anaphase</simpleChoice>
      <simpleChoice identifier="Meta">Metaphase</simpleChoice>
      <simpleChoice identifier="Telo">Telophase</simpleChoice>
      <simpleChoice identifier="Pro">Prophase</simpleChoice>
    </orderInteraction>
  </itemBody>
  <responseProcessing template="${RP}match_correct"/>
</assessmentItem>
`;

/** A matching item: two simpleMatchSets and directedPair correct responses. */
export const QTI_MATCH_ITEM = `<?xml version="1.0" encoding="UTF-8"?>
<assessmentItem ${ITEM_ATTRS} identifier="Q-CAPITALS" title="Countries and capitals" adaptive="false" timeDependent="false">
  <responseDeclaration identifier="RESPONSE" cardinality="multiple" baseType="directedPair">
    <correctResponse>
      <value>India NewDelhi</value>
      <value>Japan Tokyo</value>
      <value>Kenya Nairobi</value>
    </correctResponse>
  </responseDeclaration>
  <outcomeDeclaration identifier="MAXSCORE" cardinality="single" baseType="float">
    <defaultValue><value>3</value></defaultValue>
  </outcomeDeclaration>
  <itemBody>
    <p>Match each country to its capital city.</p>
    <matchInteraction responseIdentifier="RESPONSE" shuffle="false" maxAssociations="3">
      <simpleMatchSet>
        <simpleAssociableChoice identifier="India" matchMax="1">India</simpleAssociableChoice>
        <simpleAssociableChoice identifier="Japan" matchMax="1">Japan</simpleAssociableChoice>
        <simpleAssociableChoice identifier="Kenya" matchMax="1">Kenya</simpleAssociableChoice>
      </simpleMatchSet>
      <simpleMatchSet>
        <simpleAssociableChoice identifier="NewDelhi" matchMax="0">New Delhi</simpleAssociableChoice>
        <simpleAssociableChoice identifier="Tokyo" matchMax="0">Tokyo</simpleAssociableChoice>
        <simpleAssociableChoice identifier="Nairobi" matchMax="0">Nairobi</simpleAssociableChoice>
        <simpleAssociableChoice identifier="Lima" matchMax="0">Lima</simpleAssociableChoice>
      </simpleMatchSet>
    </matchInteraction>
  </itemBody>
  <responseProcessing template="${RP}match_correct"/>
</assessmentItem>
`;

/** An essay. No response processing at all: QTI's way of saying "a human marks it". */
export const QTI_ESSAY_ITEM = `<?xml version="1.0" encoding="UTF-8"?>
<assessmentItem ${ITEM_ATTRS} identifier="Q-ESSAY" title="Causes of the 1857 revolt" adaptive="false" timeDependent="false">
  <responseDeclaration identifier="RESPONSE" cardinality="single" baseType="string"/>
  <outcomeDeclaration identifier="MAXSCORE" cardinality="single" baseType="float">
    <defaultValue><value>10</value></defaultValue>
  </outcomeDeclaration>
  <itemBody>
    <p>Discuss the principal causes of the revolt of 1857.</p>
    <extendedTextInteraction responseIdentifier="RESPONSE" expectedLength="1800" expectedLines="20"/>
  </itemBody>
</assessmentItem>
`;

/** An upload, declared as an image: becomes a photo answer. */
export const QTI_UPLOAD_ITEM = `<?xml version="1.0" encoding="UTF-8"?>
<assessmentItem ${ITEM_ATTRS} identifier="Q-WORKING" title="Photograph your working" adaptive="false" timeDependent="false">
  <responseDeclaration identifier="RESPONSE" cardinality="single" baseType="file"/>
  <outcomeDeclaration identifier="MAXSCORE" cardinality="single" baseType="float">
    <defaultValue><value>6</value></defaultValue>
  </outcomeDeclaration>
  <itemBody>
    <p>Solve the integral on paper and photograph your working.</p>
    <uploadInteraction responseIdentifier="RESPONSE" type="image/*"/>
  </itemBody>
</assessmentItem>
`;

/** A hotspot: a real QTI interaction this platform cannot represent. */
export const QTI_HOTSPOT_ITEM = `<?xml version="1.0" encoding="UTF-8"?>
<assessmentItem ${ITEM_ATTRS} identifier="Q-HOTSPOT" title="Find the nucleus" adaptive="false" timeDependent="false">
  <responseDeclaration identifier="RESPONSE" cardinality="single" baseType="identifier">
    <correctResponse><value>SpotA</value></correctResponse>
  </responseDeclaration>
  <outcomeDeclaration identifier="MAXSCORE" cardinality="single" baseType="float">
    <defaultValue><value>2</value></defaultValue>
  </outcomeDeclaration>
  <itemBody>
    <p>Click on the nucleus of the cell.</p>
    <hotspotInteraction responseIdentifier="RESPONSE" maxChoices="1">
      <object type="image/png" data="cell.png" width="400" height="300"/>
      <hotspotChoice identifier="SpotA" shape="circle" coords="120,140,20"/>
      <hotspotChoice identifier="SpotB" shape="circle" coords="300,90,20"/>
    </hotspotInteraction>
  </itemBody>
  <responseProcessing template="${RP}match_correct"/>
</assessmentItem>
`;

/** An exact-match short text answer: supported by QTI, not by this platform. */
export const QTI_TEXT_ENTRY_ITEM = `<?xml version="1.0" encoding="UTF-8"?>
<assessmentItem ${ITEM_ATTRS} identifier="Q-SHORT" title="Capital of France" adaptive="false" timeDependent="false">
  <responseDeclaration identifier="RESPONSE" cardinality="single" baseType="string">
    <correctResponse><value>Paris</value></correctResponse>
  </responseDeclaration>
  <outcomeDeclaration identifier="MAXSCORE" cardinality="single" baseType="float">
    <defaultValue><value>1</value></defaultValue>
  </outcomeDeclaration>
  <itemBody>
    <p>Name the capital of France.</p>
    <textEntryInteraction responseIdentifier="RESPONSE" expectedLength="15"/>
  </itemBody>
  <responseProcessing template="${RP}match_correct"/>
</assessmentItem>
`;

/** Two interactions in one body: one portal question cannot hold both. */
export const QTI_COMPOSITE_ITEM = `<?xml version="1.0" encoding="UTF-8"?>
<assessmentItem ${ITEM_ATTRS} identifier="Q-COMPOSITE" title="Two questions in one" adaptive="false" timeDependent="false">
  <responseDeclaration identifier="RESPONSE" cardinality="single" baseType="identifier">
    <correctResponse><value>A</value></correctResponse>
  </responseDeclaration>
  <responseDeclaration identifier="RESPONSE2" cardinality="single" baseType="identifier">
    <correctResponse><value>Y</value></correctResponse>
  </responseDeclaration>
  <itemBody>
    <p>Answer both parts.</p>
    <choiceInteraction responseIdentifier="RESPONSE" shuffle="false" maxChoices="1">
      <simpleChoice identifier="A">First</simpleChoice>
      <simpleChoice identifier="B">Second</simpleChoice>
    </choiceInteraction>
    <choiceInteraction responseIdentifier="RESPONSE2" shuffle="false" maxChoices="1">
      <simpleChoice identifier="X">Yes</simpleChoice>
      <simpleChoice identifier="Y">No</simpleChoice>
    </choiceInteraction>
  </itemBody>
</assessmentItem>
`;

/** A choice item with a table and a figure: both flattened, both flagged. */
export const QTI_RICH_BODY_ITEM = `<?xml version="1.0" encoding="UTF-8"?>
<assessmentItem ${ITEM_ATTRS} identifier="Q-RICH" title="Read the table" adaptive="false" timeDependent="false">
  <responseDeclaration identifier="RESPONSE" cardinality="single" baseType="identifier">
    <correctResponse><value>r2</value></correctResponse>
  </responseDeclaration>
  <itemBody>
    <p>Study the diagram and the table below.</p>
    <img src="images/graph.png" alt="A velocity-time graph rising to 20 m/s"/>
    <table>
      <tbody>
        <tr><td>Time</td><td>Velocity</td></tr>
        <tr><td>0</td><td>0</td></tr>
        <tr><td>5</td><td>20</td></tr>
      </tbody>
    </table>
    <p>What is the acceleration?</p>
    <choiceInteraction responseIdentifier="RESPONSE" shuffle="false" maxChoices="1">
      <simpleChoice identifier="r1">2 m/s2</simpleChoice>
      <simpleChoice identifier="r2">4 m/s2</simpleChoice>
    </choiceInteraction>
  </itemBody>
</assessmentItem>
`;

/** An item with an answer key that names a choice the item does not contain. */
export const QTI_BROKEN_KEY_ITEM = `<?xml version="1.0" encoding="UTF-8"?>
<assessmentItem ${ITEM_ATTRS} identifier="Q-BROKEN" title="Mismatched key" adaptive="false" timeDependent="false">
  <responseDeclaration identifier="RESPONSE" cardinality="single" baseType="identifier">
    <correctResponse><value>NOT_THERE</value></correctResponse>
  </responseDeclaration>
  <itemBody>
    <p>Which is a prime number?</p>
    <choiceInteraction responseIdentifier="RESPONSE" shuffle="false" maxChoices="1">
      <simpleChoice identifier="a">4</simpleChoice>
      <simpleChoice identifier="b">7</simpleChoice>
    </choiceInteraction>
  </itemBody>
</assessmentItem>
`;

/* ---------------------------------------------------------------------------
 * Hostile documents
 * ------------------------------------------------------------------------- */

/** CWE-611. Reads a server file into the item's own text. */
export const QTI_XXE_ITEM = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE assessmentItem [
  <!ENTITY xxe SYSTEM "file:///etc/passwd">
]>
<assessmentItem ${ITEM_ATTRS} identifier="Q-EVIL" title="Harmless looking" adaptive="false" timeDependent="false">
  <responseDeclaration identifier="RESPONSE" cardinality="single" baseType="identifier">
    <correctResponse><value>A</value></correctResponse>
  </responseDeclaration>
  <itemBody>
    <p>&xxe;</p>
    <choiceInteraction responseIdentifier="RESPONSE" shuffle="false" maxChoices="1">
      <simpleChoice identifier="A">One</simpleChoice>
      <simpleChoice identifier="B">Two</simpleChoice>
    </choiceInteraction>
  </itemBody>
</assessmentItem>
`;

/** CWE-776. Two kilobytes that expand to about a gigabyte in a naive parser. */
export const QTI_BILLION_LAUGHS_ITEM = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE assessmentItem [
  <!ENTITY lol "lol">
  <!ENTITY lol1 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">
  <!ENTITY lol2 "&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;">
  <!ENTITY lol3 "&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;">
  <!ENTITY lol4 "&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;">
  <!ENTITY lol5 "&lol4;&lol4;&lol4;&lol4;&lol4;&lol4;&lol4;&lol4;&lol4;&lol4;">
  <!ENTITY lol6 "&lol5;&lol5;&lol5;&lol5;&lol5;&lol5;&lol5;&lol5;&lol5;&lol5;">
  <!ENTITY lol7 "&lol6;&lol6;&lol6;&lol6;&lol6;&lol6;&lol6;&lol6;&lol6;&lol6;">
  <!ENTITY lol8 "&lol7;&lol7;&lol7;&lol7;&lol7;&lol7;&lol7;&lol7;&lol7;&lol7;">
  <!ENTITY lol9 "&lol8;&lol8;&lol8;&lol8;&lol8;&lol8;&lol8;&lol8;&lol8;&lol8;">
]>
<assessmentItem ${ITEM_ATTRS} identifier="Q-LOL" title="Laughing" adaptive="false" timeDependent="false">
  <itemBody>
    <p>&lol9;</p>
  </itemBody>
</assessmentItem>
`;

/** An XInclude that reaches outside the package without using a DOCTYPE. */
export const QTI_XINCLUDE_ITEM = `<?xml version="1.0" encoding="UTF-8"?>
<assessmentItem ${ITEM_ATTRS} xmlns:xi="http://www.w3.org/2001/XInclude" identifier="Q-XI" title="Include" adaptive="false" timeDependent="false">
  <itemBody>
    <xi:include href="file:///etc/shadow" parse="text"/>
  </itemBody>
</assessmentItem>
`;

/* ---------------------------------------------------------------------------
 * Manifests
 * ------------------------------------------------------------------------- */

export function qtiManifest(items: ReadonlyArray<{ identifier: string; href: string }>): string {
  const resources = items
    .map(
      (item) =>
        `    <resource identifier="${item.identifier}" type="imsqti_item_xmlv2p1" href="${item.href}">\n` +
        `      <file href="${item.href}"/>\n` +
        '    </resource>',
    )
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<manifest identifier="MANIFEST-TEST" xmlns="http://www.imsglobal.org/xsd/imscp_v1p1"
  xmlns:imsmd="http://ltsc.ieee.org/xsd/LOM"
  xmlns:imsqti="http://www.imsglobal.org/xsd/imsqti_v2p1"
  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <metadata>
    <schema>QTIv2.1 Package</schema>
    <schemaversion>1.0.0</schemaversion>
  </metadata>
  <organizations/>
  <resources>
${resources}
  </resources>
</manifest>
`;
}

/** The ordinary package: a manifest and the items it names. */
export const QTI_SAMPLE_PACKAGE: ReadonlyArray<{ path: string; content: string }> = [
  {
    path: 'imsmanifest.xml',
    content: qtiManifest([
      { identifier: 'RES-CAPITAL', href: 'items/choice.xml' },
      { identifier: 'RES-NOBLE', href: 'items/multi.xml' },
      { identifier: 'RES-BOIL', href: 'items/truefalse.xml' },
      { identifier: 'RES-GRAVITY', href: 'items/numeric.xml' },
      { identifier: 'RES-MITOSIS', href: 'items/order.xml' },
      { identifier: 'RES-CAPITALS', href: 'items/match.xml' },
      { identifier: 'RES-ESSAY', href: 'items/essay.xml' },
      { identifier: 'RES-HOTSPOT', href: 'items/hotspot.xml' },
    ]),
  },
  { path: 'items/choice.xml', content: QTI_CHOICE_ITEM },
  { path: 'items/multi.xml', content: QTI_MULTI_ITEM },
  { path: 'items/truefalse.xml', content: QTI_TRUE_FALSE_ITEM },
  { path: 'items/numeric.xml', content: QTI_NUMERIC_ITEM },
  { path: 'items/order.xml', content: QTI_ORDER_ITEM },
  { path: 'items/match.xml', content: QTI_MATCH_ITEM },
  { path: 'items/essay.xml', content: QTI_ESSAY_ITEM },
  { path: 'items/hotspot.xml', content: QTI_HOTSPOT_ITEM },
];
