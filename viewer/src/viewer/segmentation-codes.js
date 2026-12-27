/**
 * What a segment can be, by coded meaning: the names that the Segments tab offers while the reader types one. All from SNOMED CT as DICOM's context
 * groups 7150 (categories) and 7151 to 7166, 7191 to 7194 (types) and those they include name them.
 *
 *   DV.segmentCodes.names()        the names in the viewer's language, for the list under the field
 *   DV.segmentCodes.find(name)     {category, type} of a name of the list, whatever its case, or null
 */
(function (DV) {
  "use strict";
  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");
  const sct = (value, meaning) => Object.freeze({ value, scheme: "SCT", meaning });
  const TISSUE = sct("85756007", "Tissue");
  const ANATOMY = sct("91723000", "Anatomical Structure");
  const ABNORMAL = sct("49755003", "Morphologically Abnormal Structure");
  const SUBSTANCE = sct("91720002", "Body Substance");
  const OBJECT = sct("260787004", "Physical object");

  // [category, value, meaning, the name in the viewer's language]
  const LIST = [
    [TISSUE, "85756007", "Tissue", () => t("Tissue")],
    [ABNORMAL, "52988006", "Lesion", () => t("Lesion")],
    [ABNORMAL, "108369006", "Neoplasm", () => t("Tumor")],
    [ABNORMAL, "14799000", "Neoplasm, Secondary", () => t("Metastasis")],
    [ABNORMAL, "4147007", "Mass", () => t("Mass")],
    [ABNORMAL, "27925004", "Nodule", () => t("Nodule")],
    [ABNORMAL, "367643001", "Cyst", () => t("Cyst")],
    [ABNORMAL, "79654002", "Edema", () => t("Edema")],
    [ABNORMAL, "50960005", "Hemorrhage", () => t("Hemorrhage")],
    [ABNORMAL, "6574001", "Necrosis", () => t("Necrosis")],
    [ABNORMAL, "44132006", "Abscess", () => t("Abscess")],
    [ABNORMAL, "396339007", "Thrombus", () => t("Thrombus")],
    [ABNORMAL, "85659009", "Aneurysm", () => t("Aneurysm")],
    [ABNORMAL, "60046008", "Pleural effusion", () => t("Pleural effusion")],
    [ABNORMAL, "36118008", "Pneumothorax", () => t("Pneumothorax")],
    [ANATOMY, "91772007", "Organ", () => t("Organ")],
    [ANATOMY, "12738006", "Brain", () => t("Brain")],
    [ANATOMY, "2748008", "Spinal cord", () => t("Spinal cord")],
    [ANATOMY, "81745001", "Eye", () => t("Eye")],
    [ANATOMY, "69748006", "Thyroid", () => t("Thyroid")],
    [ANATOMY, "76752008", "Breast", () => t("Breast")],
    [ANATOMY, "39607008", "Lung", () => t("Lung")],
    [ANATOMY, "44567001", "Trachea", () => t("Trachea")],
    [ANATOMY, "80891009", "Heart", () => t("Heart")],
    [ANATOMY, "87878005", "Left ventricle", () => t("Left ventricle")],
    [ANATOMY, "15825003", "Aorta", () => t("Aorta")],
    [ANATOMY, "59820001", "Blood Vessel", () => t("Blood vessel")],
    [ANATOMY, "10200004", "Liver", () => t("Liver")],
    [ANATOMY, "28231008", "Gallbladder", () => t("Gallbladder")],
    [ANATOMY, "78961009", "Spleen", () => t("Spleen")],
    [ANATOMY, "15776009", "Pancreas", () => t("Pancreas")],
    [ANATOMY, "64033007", "Kidney", () => t("Kidney")],
    [ANATOMY, "23451007", "Adrenal gland", () => t("Adrenal gland")],
    [ANATOMY, "69695003", "Stomach", () => t("Stomach")],
    [ANATOMY, "71854001", "Colon", () => t("Large bowel")],
    [ANATOMY, "89837001", "Bladder", () => t("Bladder")],
    [ANATOMY, "41216001", "Prostate", () => t("Prostate")],
    [ANATOMY, "35039007", "Uterus", () => t("Uterus")],
    [ANATOMY, "15497006", "Ovary", () => t("Ovary")],
    [ANATOMY, "59441001", "Lymph Node", () => t("Lymph node")],
    [ANATOMY, "51282000", "Vertebra", () => t("Vertebra")],
    [ANATOMY, "113197003", "Rib", () => t("Rib")],
    [TISSUE, "3138006", "Bone", () => t("Bone")],
    [TISSUE, "91727004", "Muscle", () => t("Muscle")],
    [TISSUE, "39937001", "Skin", () => t("Skin")],
    [ANATOMY, "38199008", "Tooth", () => t("Tooth")],
    [SUBSTANCE, "65216001", "Cerebrospinal Fluid", () => t("Cerebrospinal fluid")],
    [OBJECT, "40388003", "Implant", () => t("Implant")],
    [OBJECT, "19227008", "Foreign body", () => t("Foreign body")],
  ].map(([category, value, meaning, name]) => ({ category, type: sct(value, meaning), name }));

  const names = () => LIST.map((entry) => entry.name());
  function find(name) {
    const wanted = String(name || "").trim().toLocaleLowerCase();
    const found = LIST.find((entry) => entry.name().toLocaleLowerCase() === wanted || entry.type.meaning.toLowerCase() === wanted);
    return found ? { category: found.category, type: found.type } : null;
  }

  Object.assign(DV, { segmentCodes: { names, find } });
  if (typeof module !== "undefined" && module.exports) module.exports = { names, find, LIST };
})((globalThis.DV = globalThis.DV || {}));
