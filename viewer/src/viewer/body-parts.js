/**
 * What a study is of, by its words and tags, for the choice of priors (hanging-protocol.js): body parts, their sides, and
 * which parts are next to each other.
 *
 * Pure. Global `DVBodyParts` (classic script, before hanging-protocol.js; module.exports in node; for the headless module on
 * globalThis, src/hanging/rules.js):
 *   english(text)          upper case without accents, the Spanish, Portuguese and French words for body parts and sides in English
 *   partsOfText(text)      -> [part], of a text that english() gave
 *   partsOfCode(value)     -> [part] of a Body Part Examined value: a term of PS3.16 Annex L, else its words
 *   sidesOfText(text)      -> Map: part -> "R" | "L" | "B" (both); a part whose side isn't said isn't in it
 *   sideOfText(text)       -> the side that it names, of whatever, or ""
 *   isSided(part), isLimb(part), areNear(a, b)
 *
 * Spine levels are hanging-protocol.js's own: here the spine is found by its terms alone.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DVBodyParts = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  // ---- Other languages ----

  // Where one word alone would say something else. In the order they are applied.
  const PHRASES = [
    [/Œ/g, "OE"],
    [/\bPE(?=\s+(?:DIREITO|ESQUERDO)\b)/g, "FOOT"],
    [/\b(?:DE|EN) FACE\b/g, " "], // a frontal view
    [/\bAVANT[ -]?BRAS\b/g, "FOREARM"],
    [/\bDEDOS?(?= (?:DEL|DE LOS|DO|DOS) (?:PIES?|PES?)\b)/g, "TOE"],
    [/\b(?:SENOS PARANASALES|SEIOS (?:DA FACE|PARANASAIS))\b/g, "SINUSES"],
    [/\bMAINS\b|\bMAIN(?=\s+(?:DROITE|GAUCHE)\b)|(?<=\bLA )MAIN\b/g, "HAND"], // MAIN is an English word too
    [/\b(?:MIEMBROS?|MEMBROS?|EXTREMIDAD(?:ES?)?) SUPERIOR(?:ES)?\b|\bMEMBRES? SUPERIEURS?\b/g, "UPPER LIMB"],
    [/\b(?:MIEMBROS?|MEMBROS?|EXTREMIDAD(?:ES?)?) INFERIOR(?:ES)?\b|\bMEMBRES? INFERIEURS?\b/g, "LOWER LIMB"],
    [/\b(?:CUERPO (?:ENTERO|COMPLETO)|CORPO (?:INTEIRO|TOTAL)|CORPS ENTIER)\b/g, "WHOLE BODY"],
    [/\bRACHIS (?:ENTIER|COMPLET)\b|\b(?:COLUMNA|COLUNA) (?:COMPLETA|TOTAL)\b/g, "WHOLE SPINE"],
  ];
  const WORDS = new Map(Object.entries({
    HEAD: "CABEZA CABECA TETE CRANEO CRANIO CRANE CARA",
    BRAIN: "CEREBRO CERVEAU ENCEFALO ENCEPHALE",
    MANDIBLE: "MANDIBULA MANDIBULE MACHOIRE",
    NECK: "CUELLO PESCOCO COU",
    THYROID: "TIROIDES TIREOIDE THYROIDE",
    CHEST: "TORAX PULMON PULMONES PULMAO PULMOES POUMON POUMONS COSTILLAS COSTILLA COSTELAS COSTELA COTES",
    STERNUM: "ESTERNON ESTERNO",
    HEART: "CORAZON CORACAO COEUR CARDIACA CARDIACO CARDIAQUE",
    ABDOMEN: "HIGADO FIGADO FOIE RINON RINONES RINS REIN REINS VENTRE ABDOMINALE",
    PELVIS: "PELVIENNE PELVICA PELVICO BASSIN BACIA VEJIGA BEXIGA VESSIE",
    BREAST: "MAMA MAMAS MAMARIA MAMARIO MAMOGRAFIA SEIN SEINS",
    SPINE: "COLUMNA COLUNA RACHIS RAQUIS",
    LUMBAR: "LOMBAR LOMBAIRE LUMBAIRE", LUMBO: "LOMBO", CERVICAL: "CERVICALE", DORSAL: "DORSALE",
    THORACIC: "TORACICA THORACIQUE",
    SHOULDER: "HOMBRO HOMBROS OMBRO OMBROS EPAULE EPAULES CLAVICULA CLAVICULE ESCAPULA OMOPLATO OMOPLATE",
    HUMERUS: "HUMERO UMERO BRAZO BRAZOS BRACO BRACOS BRAS",
    ELBOW: "CODO CODOS COTOVELO COTOVELOS COUDE COUDES",
    FOREARM: "ANTEBRAZO ANTEBRACO",
    WRIST: "MUNECA MUNECAS PUNHO PUNHOS POIGNET POIGNETS",
    HAND: "MANO MANOS MAO MAOS",
    FINGER: "DEDO DEDOS DOIGT DOIGTS PULGAR POLEGAR POUCE",
    HIP: "CADERA CADERAS QUADRIL QUADRIS HANCHE HANCHES",
    FEMUR: "MUSLO MUSLOS COXA COXAS CUISSE CUISSES",
    KNEE: "RODILLA RODILLAS JOELHO JOELHOS GENOU GENOUX ROTULA ROTULE",
    LEG: "PIERNA PIERNAS PERNA PERNAS JAMBE JAMBES",
    ANKLE: "TOBILLO TOBILLOS TORNOZELO TORNOZELOS CHEVILLE CHEVILLES",
    FOOT: "PIE PIES PIED PIEDS",
    HEEL: "TALON TALONES CALCANHAR CALCANEO",
    TOE: "ORTEIL ORTEILS",
    PREGNANCY: "EMBARAZO GRAVIDEZ GROSSESSE",
    RIGHT: "DERECHO DERECHA DIREITO DIREITA DROIT DROITE",
    LEFT: "IZQUIERDO IZQUIERDA ESQUERDO ESQUERDA GAUCHE",
    BILATERAL: "BILATERALE BILATERALES BILATERAIS AMBOS AMBAS",
  }).flatMap(([word, others]) => others.split(" ").map((other) => [other, word])));

  function english(value) {
    let text = String(value == null ? "" : value).normalize("NFC").toUpperCase().replace(/_/g, " ");
    // Before the accents go: PE is a pulmonary embolism. \b knows no accents.
    text = text.replace(/(?<![A-ZÀ-Þ])PÉ(S?)(?![A-ZÀ-Þ])/g, (all, s) => (s ? "FEET" : "FOOT"));
    text = text.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    for (const [pattern, by] of PHRASES) text = text.replace(pattern, by);
    return text.replace(/[A-Z]+/g, (word) => WORDS.get(word) || word);
  }

  // ---- Words ----

  const BONE_PART = "(?:FEMORAL|HUMERAL|RADIAL|FIBULAR|METATARSAL|METACARPAL)";
  const PARTS = {
    head: `HEAD|BRAIN|SKULL|CRANIAL|INTRACRANIAL|CRANIUM|ORBITS?|ORBITAL|SINUS|SINUSES|FACIAL|FACE|NEURO|CEREBRAL|PITUITARY|SELLA|IACS?`
      + "|MANDIBLE|MANDIBULAR|MAXILLA|MAXILLARY|MAXILLOFACIAL|TMJS?|TEMPOROMANDIBULAR|JAW|NASAL|NOSE|ZYGOMA|ZYGOMATIC|MASTOIDS?|TEMPORAL BONES?"
      + "|EYES?|EARS?|SCALP|DENTAL|TEETH|TOOTH|PANOREX|CIRCLE OF WILLIS|PAROTIDS?",
    neck: "NECK|THYROID|PARATHYROIDS?|CAROTIDS?|CERVICAL SOFT|LARYNX|PHARYNX|NASOPHARYNX",
    chest: "CHEST|THORAX|LUNGS?|PULMONARY|RIBS?|CXR|PE|CTPA|MEDIASTINUM|STERNUM|STERNAL|STERNOCLAVICULAR|PLEURAL|TRACHEA|BRONCH[A-Z]*|THORACIC (?:AORTA|OUTLET|INLET)",
    cardiac: "CARDIAC|HEART|CORONARY|CORONARIES|(?<!(?:SPIN|GRADIENT|GRE) )ECHO|MYOCARDIAL|MYOCARDIUM",
    abdomen: "ABD|AXR|GALL BLADDER|ABDO|ABDOMEN|ABDOMINAL|ABDOMINOPELVIC|LIVER|HEPATIC|HEPATOBILIARY|KIDNEYS?|RENAL|ADRENALS?|PANCREAS|PANCREATIC|GALLBLADDER|BILIARY"
      + "|SPLEEN|BOWEL|KUB|COLON|STOMACH|GASTRIC|DUODENUM|APPENDIX|ENTEROGRAPHY|UROGRAM|UROGRAPHY|IVP|URETERS?|MRCP|ERCP|UGI|UPPER GI|CTAP|[RL][UL]Q",
    pelvis: "PELVIS|PELVIC|PELV|ABDOMINOPELVIC|CTAP|PROSTATE|UTERUS|UTERINE|OVARIAN|OVARY|OVARIES|ENDOMETRI[A-Z]*|(?<!GALL )BLADDER|RECTUM|RECTAL|TRANSVAGINAL|TV|PUBIS"
      + "|SACROILIAC|S\\.?I JOINTS?|HYSTEROSALPINGOGRA[A-Z]*|HSG",
    breast: "BREASTS?|MAMMO|MAMMOGRAMS?|MAMMOGRAPHY|MAMMOGRAPHIE|TOMOSYNTHESIS",
    spine: "SPINES?|SPINAL|LUMBAR|THORACIC(?! (?:AORTA|OUTLET|INLET))|CERVICAL(?! SOFT)|SACRUM|SACRAL|COCCYX|SCOLIOSIS|[CLT]-?SPINE",
    esophagus: "O?ESOPHAGUS|O?ESOPHAG[A-Z]*|SWALLOW",
    scrotum: "SCROTUM|SCROTAL|TESTICULAR|TESTICLES?|TESTIS|TESTES",
    fetus: "OB|OBSTETRICA?L?|FETAL|FETUS|PREGNANCY|PREGNANT",
    shoulder: "SHOULDERS?|CLAVICLES?|SCAPULAE?|SCAPULAR|A\\/?C JOINTS?|ACROMIOCLAVICULAR|GLENOHUMERAL|ROTATOR CUFF",
    upperarm: "HUMERUS|HUMERI|UPPER ARMS?",
    elbow: "ELBOWS?|OLECRANON|RADIAL HEAD",
    forearm: "FOREARMS?|RADIUS|ULNA|ULNAR?",
    wrist: "WRISTS?|CARPAL|CARPUS|SCAPHOID",
    hand: "HANDS?|METACARP[A-Z]*|BONE AGE",
    finger: "FINGERS?|THUMBS?",
    hip: "HIPS?|ACETABUL[A-Z]*|FEMORAL (?:HEAD|NECK)",
    femur: "FEMURS?|FEMORA|FEMORAL(?! (?:HEAD|NECK))|THIGHS?",
    knee: "KNEES?|PATELLAE?|PATELLAS|PATELLAR|TIBIAL PLATEAU",
    lowerleg: "TIBIAS?|TIBIAL(?! PLATEAU)|FIBULAS?|FIBULAR|TIB ?[/ -] ?FIBS?|TIBFIB|LOWER LEGS?|CALF|CALVES",
    ankle: "ANKLES?|MALLEOL[A-Z]*|ACHILLES",
    foot: "FOOT|FEET|HEELS?|CALCANE[A-Z]*|TARSAL|TARSUS|METATARS[A-Z]*|LISFRANC|HINDFOOT|MIDFOOT|FOREFOOT|TALUS",
    toe: "TOES?|HALLUX",
    upperlimb: "(?:UPPER|UPR) (?:EXTREMIT(?:Y|IES)|EXTR?|LIMBS?)|(?<!C[ -])ARMS?",
    lowerlimb: "(?:LOWER|LWR|LOW) (?:EXTREMIT(?:Y|IES)|EXTR?|LIMBS?)|LEGS?|RUN-?OFF",
    limb: "EXTREMIT(?:Y|IES)|LIMBS?|DIGITS?",
  };
  const PATTERNS = Object.entries(PARTS).map(([part, words]) => [part, new RegExp(`\\b(?:${words})\\b`)]);
  // "FEMORAL HEAD" is no head, "NECK OF FEMUR" no neck.
  const OF_A_BONE = new RegExp(`\\b${BONE_PART} (?:HEAD|NECK)S?\\b|\\b(?:HEAD|NECK) OF (?:THE )?(?=FEMUR|HUMERUS|RADIUS|FIBULA)`, "g");
  const WHOLE = new RegExp("\\b(?:(?:WHOLE|ENTIRE|TOTAL)[ -]?BODY|(?:BONE|SKELETAL|OSSEOUS|METASTATIC) SURVEY|BABYGRAM"
    + "|(?:BASE OF )?(?:SKULL|EYES?|ORBITS?|VERTEX|HEAD)(?: BASE)? ?(?:-|TO|THRU|THROUGH) ?(?:MID)?[ -]?(?:PROXIMAL )?(?:THIGHS?|FEMURS?|KNEES?|TOES?|FEET|FOOT))\\b", "g");
  // Of the whole body where nothing else is named.
  const WHOLE_IF_UNNAMED = /\bBONE SCAN\b/;
  const CHEST_TO_PELVIS = /\bCAP\b|\bC\/A\/P\b/;

  const plain = (text) => String(text || "").replace(/[^A-Z0-9/ -]+/g, " ").replace(/\s+/g, " ").trim();

  function partsOfText(text) {
    const given = plain(text);
    if (!given) return [];
    const rest = given.replace(WHOLE, " ");
    const noBones = rest.replace(OF_A_BONE, " ");
    const found = new Set(PATTERNS.filter(([part, pattern]) => pattern.test(part === "head" || part === "neck" ? noBones : rest)).map(([part]) => part));
    if (CHEST_TO_PELVIS.test(rest)) for (const part of ["chest", "abdomen", "pelvis"]) found.add(part);
    if (rest !== given || (!found.size && WHOLE_IF_UNNAMED.test(given))) found.add("whole");
    return withoutGeneric([...found]);
  }

  // ---- Body Part Examined ----

  // The terms of PS3.16 Annex L that partsOfText doesn't read as they are written, and some that are in use without being one.
  const CODES = new Map(Object.entries({
    head: "3RDVENTRICLE 4THVENTRICLE ACA MCA PCA BASILARA CEREBELLUM CEREBHEMISPHERE CEREBRALA CHEEK CHOROIDPLEXUS CIRCLEOFWILLIS CORNEA EAC"
      + " ENDONASAL ENDONASOPHARYNYX EYELID FACIALA FONTANEL FRONTALSINUS LACRIMALA LATVENTRICLE LINGUALA MASTOID MOUTH OCCIPTALV OCCPITALA OPHTHALMICA"
      + " OPTICCANAL POSCOMMA ANTCOMMA SCLERA THALAMUS TONGUE FACIALBONES NASALBONES SINUSES HEADNECK",
    neck: "BULB CCA ECA ICA EXTJUGV INTJUGULARV HYPOPHARYNX PHARYNXLARYNX SUBMANDIBULAR SUPRACLAVICULAR SUPTHYROIDA VERTEBRALA HEADNECK NECKCHEST NECKCHESTABDOMEN NECKCHESTABDPELV",
    chest: "AORTA AORTICARCH ASCAORTA DESCAORTA THORACICAORTA AZYGOSVEIN BRONCHUS INNOMINATEA INNOMINATEV INTMAMMARYA PARASTERNAL SCJOINT SVC THYMUS TRACHEABRONCHUS"
      + " PULMONARYA PULMONARYV LPULMONARYA RPULMONARYA LSUPPULMONARYV RSUPPULMONARYV CHESTABDOMEN CHESTABDPELVIS NECKCHEST NECKCHESTABDOMEN NECKCHESTABDPELV TRUNK UPPERTRUNK",
    cardiac: "CARDIOVASCSYS CORONARYARTERY CORONARYSINUS ANTCARDIACV ENDOCARDIAC LATRIUM RATRIUM LVENTRICLE RVENTRICLE",
    abdomen: "AORTA ABDOMENPELVIS ABDOMINALAORTA ADRENAL ASCENDINGCOLON DESCENDINGCOLON TRANSVERSECOLON SIGMOID BILEDUCT BILIARYTRACT CELIACA COMMONBILEDUCT PANCBILEDUCT"
      + " PANCREATICDUCT EPIGASTRIC FLANK GASTRICV HEPATICA HEPATICV LHEPATICV RHEPATICV MIDHEPATICV ILEUM JEJUNUM INFMESA SMA INFVENACAVA LARGEINTESTINE"
      + " SMALLINTESTINE LHYPOCHONDRIAC RHYPOCHONDRIAC LLUMBAR RLUMBAR MESENTRICA MESENTRICV MORISONSPOUCH PORTALV LPORTALV RPORTALV RENALA RENALV ENDORENAL"
      + " RETROPERITONEUM SPLENICA SPLENICV SUBCOSTAL UGITRACT UMBILICAL UPRURINARYTRACT URINARYTRACT CHESTABDOMEN CHESTABDPELVIS NECKCHESTABDOMEN NECKCHESTABDPELV TRUNK LOWERTRUNK",
    pelvis: "PENIS PENILEA ABDOMENPELVIS ANUS ANUSRECTUMSIGMD BLADDERURETHRA CERVIX COMILIACA COMILIACV CULDESAC ENDOMETRIUM ENDORECTAL ENDOVAGINAL ENDOVESICAL EXTILIACA EXTILIACV"
      + " GLUTEAL BUTTOCK HYPOGASTRIC ILIACA ILIACV INTILIACA ILIUM INGUINAL LINGUINAL RINGUINAL PERINEUM PELVISLOWEXTREMT SEMVESICLE SIJOINT SUPRAPUBIC URETHRA"
      + " VAGINA VULVA CHESTABDPELVIS NECKCHESTABDPELV TRUNK LOWERTRUNK",
    scrotum: "EPIDIDYMIS",
    fetus: "AMNIOTICFLUID FETALARM FETALDIGIT FETALHEART FETALLEG FETALPOLE GESTSAC PLACENTA",
    esophagus: "ENDOESOPHAGEAL",
    spine: "CSPINE TSPINE LSPINE SSPINE CTSPINE TLSPINE LSSPINE WHOLESPINE SPINALCORD BACK ATLANTOAXIAL ATLANTOOCCIPITAL TAIL",
    shoulder: "ACJOINT AXILLA AXILLARYA AXILLARYV SUBCLAVIANA SUBCLAVIANV",
    upperarm: "UPPERARM BRACHIALA BRACHIALV",
    elbow: "ANTECUBITALV",
    forearm: "RADIUSULNA RADIALA ULNARA",
    finger: "DISTALPHALANX",
    femur: "CFA CFV SFA SFV SFJ FEMORALA FEMORALV LFEMORALA RFEMORALA PROFFEMA PROFFEMV",
    knee: "GENICULARA POPLITEALA POPLITEALV POPLITEALFOSSA STIFLE",
    lowerleg: "TIBIAFIBULA TIBFIB LOWERLEG ANTTIBIALA POSTIBIALA PERONEALA",
    foot: "SESAMOID",
    upperlimb: "UPPERLIMB UPPEREXTREMITY CEPHALICV",
    lowerlimb: "LOWERLIMB LOWEREXTREMITY LEGS GSV SAPHENOUSV PELVISLOWEXTREMT",
    whole: "WHOLEBODY",
  }).reduce((all, [part, codes]) => {
    for (const code of codes.split(" ")) all.set(code, [...(all.get(code) || []), part]);
    return all;
  }, new Map()));

  function partsOfCode(value) {
    const text = english(value);
    const known = CODES.get(text.replace(/[^A-Z0-9]/g, ""));
    return known ? [...known] : partsOfText(text);
  }

  // ---- Which parts belong together ----

  const UPPER = ["shoulder", "upperarm", "elbow", "forearm", "wrist", "hand", "finger"];
  const LOWER = ["hip", "femur", "knee", "lowerleg", "ankle", "foot", "toe"];
  const LIMBS = new Set([...UPPER, ...LOWER, "upperlimb", "lowerlimb", "limb"]);
  const isLimb = (part) => LIMBS.has(part);
  const isSided = (part) => part === "breast" || LIMBS.has(part);

  // Down each limb, then the others.
  const NEXT = [...[UPPER, LOWER].flatMap((limb) => limb.slice(1).map((part, i) => [limb[i], part])),
    ["pelvis", "hip"], ["cardiac", "chest"], ["esophagus", "abdomen"], ["fetus", "pelvis"]];
  const PAIRS = new Set(NEXT.flatMap(([a, b]) => [`${a} ${b}`, `${b} ${a}`]));
  const holds = (whole, part) => whole === "whole" || (whole === "limb" && LIMBS.has(part))
    || (whole === "upperlimb" && UPPER.includes(part)) || (whole === "lowerlimb" && LOWER.includes(part));
  // Next to each other, or one a part of the other. Two that are only "a limb" may be any two.
  const areNear = (a, b) => PAIRS.has(`${a} ${b}`) || holds(a, b) || holds(b, a);

  // "KNEE" says more than "LOWER EXTREMITY", and that more than "EXTREMITY".
  function withoutGeneric(parts) {
    const isSaid = (part) => (part === "limb" ? parts.some((p) => p !== "limb" && LIMBS.has(p))
      : part === "upperlimb" ? parts.some((p) => UPPER.includes(p)) : part === "lowerlimb" && parts.some((p) => LOWER.includes(p)));
    return parts.filter((part) => !isSaid(part));
  }

  // ---- Sides ----

  const SIDED_WORDS = [...LIMBS, "breast"].map((part) => PARTS[part]).filter(Boolean).join("|");
  const RIGHT = new RegExp(`\\b(?:RIGHT|RT)\\b|\\bR(?=[ -]+(?:${SIDED_WORDS})\\b)|(?<=\\b(?:${SIDED_WORDS})[ -]+)R\\b`);
  const LEFT = new RegExp(`\\b(?:LEFT|LT)\\b|\\bL(?=[ -]+(?:${SIDED_WORDS})\\b)|(?<=\\b(?:${SIDED_WORDS})[ -]+)L\\b(?![ -]*SPINE)`);
  const EACH_SIDE = new RegExp(`${RIGHT.source}|${LEFT.source}`, "g");
  const BOTH = /\b(?:BILATERAL|BILAT|BIL|BOTH|B\/L)\b/;
  const both = (a, b) => (a && b && a !== b ? "B" : a || b || "");

  // The side or sides that a text names, whatever it says them of -> "R" | "L" | "B" | "".
  function sideOfText(text) {
    const words = plain(text);
    return BOTH.test(words) ? "B" : both(RIGHT.test(words) ? "R" : "", LEFT.test(words) ? "L" : "");
  }

  // "LEFT KNEE/RIGHT ANKLE", "KNEE LEFT ANKLE RIGHT": a piece for each side, where each of them has a part of its own.
  function piecesBySide(words) {
    const sides = [...words.matchAll(EACH_SIDE)];
    if (sides.length < 2) return [words];
    const isBefore = !partsOfText(words.slice(0, sides[0].index)).some(isSided);
    const cuts = isBefore ? sides.slice(1).map((m) => m.index) : sides.slice(0, -1).map((m) => m.index + m[0].length);
    const pieces = [0, ...cuts].map((from, i) => words.slice(from, cuts[i]));
    return pieces.every((piece) => partsOfText(piece).some(isSided)) ? pieces : [words];
  }

  // "LEFT KNEE AND ANKLE, RIGHT HIP": a side holds for the parts it stands with and those after it, until the next one; one
  // without a part for the parts before it that have none ("KNEE, LEFT"), or else for the last ones too ("KNEE RT & LT").
  function sidesOfText(text) {
    const out = new Map();
    let last = "";
    let open = [];
    let latest = [];
    for (const words of String(text || "").split(/[,;&+]|\bAND\b/).flatMap((piece) => piecesBySide(plain(piece)))) {
      const side = sideOfText(words);
      const parts = partsOfText(words).filter(isSided);
      if (side && !parts.length) for (const part of open.length ? open : latest) out.set(part, both(out.get(part), side));
      if (side) open = [];
      last = side || last;
      if (parts.length) latest = parts;
      for (const part of parts) {
        if (last) out.set(part, both(out.get(part), last));
        else open.push(part);
      }
    }
    return out;
  }

  return { english, partsOfText, partsOfCode, sidesOfText, sideOfText, isSided, isLimb, areNear };
});
