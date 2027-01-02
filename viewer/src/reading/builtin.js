// The reading protocols that come with the viewer: drafts, until a radiologist has been through them. Each rests on what is published, which it names.
export const BUILTIN = Object.freeze([
  {
    "type": "dcmnorm-reading-protocol",
    "version": 1,
    "id": "4d-lung-ct",
    "name": "4D CT of the lung",
    "match": {
      "modalities": [
        "CT"
      ],
      "overTime": true
    },
    "review": {
      "status": "draft"
    },
    "marks": {
      "target": {
        "label": "the tumor",
        "structure": "^(gtv|itv|ctv|tumou?r|target|lesion)",
        "else": "ask"
      },
      "lungs": {
        "label": "the lungs",
        "structure": "^(r|l|rt|lt|right|left|both)?[ _-]*lungs?",
        "all": true,
        "else": "middle"
      }
    },
    "steps": [
      {
        "id": "check-the-scan",
        "title": "Check the scan",
        "hang": {
          "layout": "1x2",
          "link": false,
          "panes": [
            {
              "study": "current",
              "modality": "CT",
              "view": "axial",
              "look": {
                "window": {
                  "center": -600,
                  "width": 1500,
                  "unit": "HU"
                }
              }
            },
            {
              "study": "current",
              "sameSeriesAs": 0,
              "view": "coronal",
              "look": {
                "window": {
                  "center": -600,
                  "width": 1500,
                  "unit": "HU"
                }
              }
            }
          ]
        },
        "panes": [
          {
            "at": {
              "mark": "lungs"
            },
            "time": 0
          },
          {
            "at": {
              "mark": "lungs",
              "centered": true
            },
            "zoom": 1.3,
            "time": 0
          }
        ],
        "outlines": "none",
        "guide": {
          "say": "Is the whole chest in it, from the top of the lungs to below the diaphragm? Any steps, doubled edges or streaks?"
        }
      },
      {
        "id": "check-the-breathing",
        "title": "Check the breathing",
        "needs": [
          "time"
        ],
        "hang": {
          "layout": "1x2",
          "link": false,
          "panes": [
            {
              "study": "current",
              "modality": "CT",
              "view": "coronal",
              "look": {
                "window": {
                  "center": -600,
                  "width": 1500,
                  "unit": "HU"
                }
              }
            },
            {
              "study": "current",
              "sameSeriesAs": 0,
              "view": "sagittal",
              "look": {
                "window": {
                  "center": -600,
                  "width": 1500,
                  "unit": "HU"
                }
              }
            }
          ]
        },
        "panes": [
          {
            "at": {
              "mark": "lungs",
              "centered": true
            },
            "zoom": 1.5,
            "time": 0
          },
          {
            "at": {
              "mark": "target"
            },
            "zoom": 1.5,
            "time": 0
          }
        ],
        "outlines": "none",
        "play": [
          {
            "pane": 0
          }
        ],
        "guide": {
          "say": "Watch the diaphragm. Does it move smoothly through the phases and come back to where it was?",
          "why": "Irregular breathing shows as steps and doubled edges, above all at the diaphragm, and then the motion and the size of the target can't be trusted.",
          "sources": [
            {
              "title": "AAPM Task Group 76: The management of respiratory motion in radiation oncology. Med Phys 2006",
              "url": "https://doi.org/10.1118/1.2349696"
            }
          ]
        }
      },
      {
        "id": "find-the-target",
        "title": "Find the target",
        "hang": {
          "layout": "1x2",
          "link": false,
          "panes": [
            {
              "study": "current",
              "modality": "CT",
              "look": {
                "window": {
                  "center": -600,
                  "width": 1500,
                  "unit": "HU"
                }
              }
            },
            {
              "study": "current",
              "sameSeriesAs": 0,
              "look": {
                "window": {
                  "center": 40,
                  "width": 400,
                  "unit": "HU"
                }
              }
            }
          ]
        },
        "panes": [
          {
            "at": {
              "mark": "target"
            },
            "time": 0
          },
          {
            "at": {
              "mark": "target"
            },
            "time": 0
          }
        ],
        "outlines": "mark",
        "ask": {
          "measure": "length",
          "pane": 1
        },
        "keyImage": true,
        "guide": {
          "say": "Look at its edge in lung and at what it touches in soft tissue. Does the outline fit? Measure the longest diameter and keep the image (K)."
        }
      },
      {
        "id": "watch-it-move",
        "title": "Watch it move",
        "needs": [
          "time"
        ],
        "hang": {
          "layout": "2x2",
          "link": false,
          "panes": [
            {
              "study": "current",
              "modality": "CT",
              "view": "axial",
              "look": {
                "window": {
                  "center": -600,
                  "width": 1500,
                  "unit": "HU"
                }
              }
            },
            {
              "study": "current",
              "sameSeriesAs": 0,
              "view": "axial",
              "look": {
                "window": {
                  "center": 40,
                  "width": 400,
                  "unit": "HU"
                }
              }
            },
            {
              "study": "current",
              "sameSeriesAs": 0,
              "view": "coronal",
              "look": {
                "window": {
                  "center": -600,
                  "width": 1500,
                  "unit": "HU"
                }
              }
            },
            {
              "study": "current",
              "sameSeriesAs": 0,
              "view": "sagittal",
              "look": {
                "window": {
                  "center": -600,
                  "width": 1500,
                  "unit": "HU"
                }
              }
            }
          ]
        },
        "panes": [
          {
            "at": {
              "mark": "target",
              "centered": true
            },
            "zoom": 2,
            "time": 0
          },
          {
            "at": {
              "mark": "target",
              "centered": true
            },
            "zoom": 2,
            "time": 0
          },
          {
            "at": {
              "mark": "target",
              "centered": true
            },
            "zoom": 2,
            "time": 0
          },
          {
            "at": {
              "mark": "target",
              "centered": true
            },
            "zoom": 2,
            "time": 0
          }
        ],
        "outlines": "none",
        "play": [
          {
            "pane": 2
          },
          {
            "pane": 3
          }
        ],
        "guide": {
          "say": "Which way does it go, and how far? Does it slide along the chest wall, the vessels or the heart, or move with them?",
          "why": "Lung tumors mostly move head to foot, and more in the lower lung.",
          "sources": [
            {
              "title": "Motion management for SBRT of thoracic and upper abdominal tumors: a review from NRG Oncology, 2017",
              "url": "https://pmc.ncbi.nlm.nih.gov/articles/PMC5473359/"
            }
          ]
        }
      },
      {
        "id": "measure-the-range",
        "title": "Measure the range",
        "needs": [
          "time"
        ],
        "hang": {
          "layout": "1x2",
          "link": false,
          "panes": [
            {
              "study": "current",
              "modality": "CT",
              "view": "coronal",
              "look": {
                "window": {
                  "center": -600,
                  "width": 1500,
                  "unit": "HU"
                }
              }
            },
            {
              "study": "current",
              "sameSeriesAs": 0,
              "view": "coronal",
              "look": {
                "window": {
                  "center": -600,
                  "width": 1500,
                  "unit": "HU"
                }
              }
            }
          ]
        },
        "panes": [
          {
            "at": {
              "mark": "target",
              "centered": true
            },
            "zoom": 2.2,
            "time": 0
          },
          {
            "at": {
              "mark": "target",
              "centered": true
            },
            "zoom": 2.2,
            "time": "farthest"
          }
        ],
        "outlines": "none",
        "ask": {
          "measure": "length",
          "pane": 1
        },
        "guide": {
          "say": "Left the first phase, right the one where the target is farthest from there. Measure how far one edge moved, head to foot.",
          "why": "More than 5 mm in any direction is where the task group advises managing the motion, if the patient can tolerate it.",
          "sources": [
            {
              "title": "AAPM Task Group 76: The management of respiratory motion in radiation oncology. Med Phys 2006",
              "url": "https://doi.org/10.1118/1.2349696"
            }
          ]
        }
      },
      {
        "id": "check-the-outlines",
        "title": "Check the outlines",
        "needs": [
          "outlines",
          "time"
        ],
        "hang": {
          "layout": "1x2",
          "link": false,
          "panes": [
            {
              "study": "current",
              "modality": "CT",
              "view": "coronal",
              "look": {
                "window": {
                  "center": -600,
                  "width": 1500,
                  "unit": "HU"
                }
              }
            },
            {
              "study": "current",
              "sameSeriesAs": 0,
              "view": "sagittal",
              "look": {
                "window": {
                  "center": -600,
                  "width": 1500,
                  "unit": "HU"
                }
              }
            }
          ]
        },
        "panes": [
          {
            "at": {
              "mark": "target",
              "centered": true
            },
            "zoom": 2.2,
            "time": 0
          },
          {
            "at": {
              "mark": "target",
              "centered": true
            },
            "zoom": 2.2,
            "time": 0
          }
        ],
        "outlines": "all-times",
        "play": [
          {
            "pane": 0
          }
        ],
        "guide": {
          "say": "All phases are outlined at once: together they are the room the target moves in. Does it stay inside in every phase?",
          "why": "The room that the target moves in, over all phases, is what a plan has to cover (internal target volume).",
          "sources": [
            {
              "title": "Motion management for SBRT of thoracic and upper abdominal tumors: a review from NRG Oncology, 2017",
              "url": "https://pmc.ncbi.nlm.nih.gov/articles/PMC5473359/"
            }
          ]
        }
      },
      {
        "id": "look-at-the-rest",
        "title": "Look at the rest",
        "hang": {
          "layout": "2x2",
          "link": true,
          "panes": [
            {
              "study": "current",
              "modality": "CT",
              "view": "axial",
              "look": {
                "window": {
                  "center": 40,
                  "width": 400,
                  "unit": "HU"
                }
              }
            },
            {
              "study": "current",
              "sameSeriesAs": 0,
              "view": "axial",
              "look": {
                "window": {
                  "center": -600,
                  "width": 1500,
                  "unit": "HU"
                }
              }
            },
            {
              "study": "current",
              "sameSeriesAs": 0,
              "view": "axial",
              "look": {
                "window": {
                  "center": 450,
                  "width": 1500,
                  "unit": "HU"
                }
              }
            },
            {
              "study": "current",
              "sameSeriesAs": 0,
              "view": "coronal",
              "look": {
                "window": {
                  "center": 450,
                  "width": 1500,
                  "unit": "HU"
                }
              }
            }
          ]
        },
        "panes": [
          {
            "at": {
              "mark": "lungs",
              "offsetMm": 125,
              "centered": true
            },
            "zoom": 1.2,
            "time": 0
          },
          {
            "at": {
              "mark": "lungs",
              "offsetMm": 125,
              "centered": true
            },
            "zoom": 1.2,
            "time": 0
          },
          {
            "at": {
              "mark": "lungs",
              "offsetMm": 125,
              "centered": true
            },
            "zoom": 1.2,
            "time": 0
          },
          {
            "at": {
              "mark": "lungs",
              "centered": true
            },
            "zoom": 1.2,
            "time": 0
          }
        ],
        "outlines": "none",
        "scroll": {
          "pane": 0,
          "mark": "lungs",
          "mm": [
            125,
            -80
          ]
        },
        "guide": {
          "say": "Scroll from the top of the lungs to the upper abdomen: nodes, the other lung, heart and vessels, liver and adrenals, bones."
        }
      },
      {
        "id": "sum-up",
        "title": "Sum up",
        "hang": {
          "layout": "2x2",
          "link": false,
          "panes": [
            {
              "study": "current",
              "modality": "CT",
              "view": "axial",
              "look": {
                "window": {
                  "center": 40,
                  "width": 400,
                  "unit": "HU"
                }
              }
            },
            {
              "study": "current",
              "sameSeriesAs": 0,
              "view": "axial",
              "look": {
                "window": {
                  "center": -600,
                  "width": 1500,
                  "unit": "HU"
                }
              }
            },
            {
              "study": "current",
              "sameSeriesAs": 0,
              "view": "axial",
              "look": {
                "window": {
                  "center": 450,
                  "width": 1500,
                  "unit": "HU"
                }
              }
            },
            {
              "study": "current",
              "sameSeriesAs": 0,
              "view": "coronal",
              "look": {
                "window": {
                  "center": 450,
                  "width": 1500,
                  "unit": "HU"
                }
              }
            }
          ]
        },
        "panes": [
          {
            "at": {
              "mark": "lungs",
              "offsetMm": -80,
              "centered": true
            },
            "zoom": 1.2,
            "time": 0
          },
          {
            "at": {
              "mark": "lungs",
              "offsetMm": -80,
              "centered": true
            },
            "zoom": 1.2,
            "time": 0
          },
          {
            "at": {
              "mark": "lungs",
              "offsetMm": -80,
              "centered": true
            },
            "zoom": 1.2,
            "time": 0
          },
          {
            "at": {
              "mark": "lungs",
              "centered": true
            },
            "zoom": 1.2,
            "time": 0
          }
        ],
        "outlines": "none",
        "report": {
          "mark": "target",
          "findings": "Technique: 4D CT of the chest, [contrast], [phases] phases of the breathing cycle.\nBreathing: [breathing].\nTarget: [target], [diameter] in the axial plane.\nMotion: [range], mostly [direction], farthest at the [farthest] phase.\nOutlines: [outlines].\nOther: [other].",
          "impression": "[target], [diameter], moves [range] with breathing.\n[advice]\nDraft. Not read by a radiologist."
        },
        "guide": {
          "say": "Say what the target is, how big, how far and which way it moves, whether the breathing was regular, and what else was seen."
        }
      }
    ]
  },
  {
    "type": "dcmnorm-reading-protocol",
    "version": 1,
    "id": "chest-x-ray-two-views",
    "name": "Chest x-ray, two views",
    "match": {
      "modalities": [
        "CR",
        "DX"
      ],
      "bodyParts": [
        "chest",
        "thorax"
      ]
    },
    "review": {
      "status": "draft"
    },
    "marks": {},
    "steps": [
      {
        "id": "check-the-images",
        "title": "Check the images",
        "hang": {
          "layout": "1x2",
          "link": false,
          "panes": [
            {
              "study": "current",
              "words": [
                "pa",
                "ap",
                "frontal",
                "front"
              ]
            },
            {
              "study": "current",
              "words": [
                "lat",
                "lateral",
                "ll",
                "rl",
                "lld",
                "rld"
              ]
            }
          ]
        },
        "guide": {
          "say": "Are the lungs whole on both views, from the apices to the costophrenic angles? Is the patient turned, is the breath deep enough, is it too light or too dark?",
          "why": "Image quality and positioning decide what can be seen, and poor ones are a cause of missed findings.",
          "sources": [
            {
              "title": "Royal College of Radiologists: Adapted anatomical image criteria for PA chest radiography",
              "url": "https://www.rcr.ac.uk/career-development/audit-quality-improvement/auditlive-radiology-templates/adapted-anatomical-image-criteria-for-pa-chest-radiography/"
            },
            {
              "title": "Choi G et al. Missed lung cancers on chest radiograph: common blind spots. J Korean Soc Radiol 2020",
              "url": "https://doi.org/10.3348/jksr.2020.81.2.351"
            }
          ]
        }
      },
      {
        "id": "compare-with-the-prior",
        "title": "Compare with the prior",
        "needs": [
          "prior"
        ],
        "hang": {
          "layout": "1x2",
          "link": true,
          "panes": [
            {
              "study": "current",
              "words": [
                "pa",
                "ap",
                "frontal",
                "front"
              ]
            },
            {
              "study": "prior",
              "sameAsPane": 0
            }
          ]
        },
        "guide": {
          "say": "What is new, larger or gone? Look at the same place on both images.",
          "why": "Comparing with earlier images makes subtle and slow changes visible, above all at the hila.",
          "sources": [
            {
              "title": "Gefter WB et al. Commonly missed findings on chest radiographs: causes and consequences. Chest 2023",
              "url": "https://doi.org/10.1016/j.chest.2022.10.039"
            },
            {
              "title": "del Ciello A et al. Missed lung cancer: when, where, and why? Diagn Interv Radiol 2017",
              "url": "https://doi.org/10.5152/dir.2016.16187"
            }
          ]
        }
      },
      {
        "id": "lungs",
        "title": "Lungs and pleura",
        "hang": {
          "layout": "1x1",
          "link": false,
          "panes": [
            {
              "study": "current",
              "words": [
                "pa",
                "ap",
                "frontal",
                "front"
              ]
            }
          ]
        },
        "guide": {
          "say": "Compare the right and the left lung, zone by zone. Follow the pleura all the way round: a line, fluid, thickening?",
          "why": "Going through every part of the image in the same order each time makes sure that none is left out.",
          "sources": [
            {
              "title": "Gefter WB et al. Commonly missed findings on chest radiographs: causes and consequences. Chest 2023",
              "url": "https://doi.org/10.1016/j.chest.2022.10.039"
            }
          ]
        }
      },
      {
        "id": "hila-mediastinum-heart",
        "title": "Hila, mediastinum and heart",
        "hang": {
          "layout": "1x1",
          "link": false,
          "panes": [
            {
              "study": "current",
              "words": [
                "pa",
                "ap",
                "frontal",
                "front"
              ]
            }
          ]
        },
        "guide": {
          "say": "Hila: height, size and density, right against left. Then the trachea, the edges of the mediastinum, the heart's size and its borders.",
          "why": "The hilum is the hardest part of the image to read, and a common place of missed lung cancers; the area beside the mediastinum is the second most common.",
          "sources": [
            {
              "title": "Choi G et al. Missed lung cancers on chest radiograph: common blind spots. J Korean Soc Radiol 2020",
              "url": "https://doi.org/10.3348/jksr.2020.81.2.351"
            }
          ]
        }
      },
      {
        "id": "places-easily-missed",
        "title": "Places that are easily missed",
        "hang": {
          "layout": "1x1",
          "link": false,
          "panes": [
            {
              "study": "current",
              "words": [
                "pa",
                "ap",
                "frontal",
                "front"
              ]
            }
          ]
        },
        "guide": {
          "say": "Look once more at the apices behind the first ribs and the clavicles, behind the heart, below the domes of the diaphragm, and behind the ribs.",
          "why": "Most lung cancers that are missed on chest x-rays lie where bones, vessels, the heart or the diaphragm are in front of them.",
          "sources": [
            {
              "title": "Gefter WB et al. Commonly missed findings on chest radiographs: causes and consequences. Chest 2023",
              "url": "https://doi.org/10.1016/j.chest.2022.10.039"
            },
            {
              "title": "del Ciello A et al. Missed lung cancer: when, where, and why? Diagn Interv Radiol 2017",
              "url": "https://doi.org/10.5152/dir.2016.16187"
            },
            {
              "title": "Choi G et al. Missed lung cancers on chest radiograph: common blind spots. J Korean Soc Radiol 2020",
              "url": "https://doi.org/10.3348/jksr.2020.81.2.351"
            }
          ]
        }
      },
      {
        "id": "lateral-view",
        "title": "Lateral view",
        "hang": {
          "layout": "1x2",
          "link": false,
          "panes": [
            {
              "study": "current",
              "words": [
                "pa",
                "ap",
                "frontal",
                "front"
              ]
            },
            {
              "study": "current",
              "words": [
                "lat",
                "lateral",
                "ll",
                "rl",
                "lld",
                "rld"
              ]
            }
          ]
        },
        "guide": {
          "say": "Does the spine get darker towards the diaphragm? Is the space behind the sternum and behind the heart clear? Look at the hila and both angles at the back.",
          "why": "If the spine gets lighter on its way down, something lies in the lung in front of it (the spine sign). Some lung cancers are seen on the lateral view only.",
          "sources": [
            {
              "title": "del Ciello A et al. Missed lung cancer: when, where, and why? Diagn Interv Radiol 2017",
              "url": "https://doi.org/10.5152/dir.2016.16187"
            },
            {
              "title": "Choi G et al. Missed lung cancers on chest radiograph: common blind spots. J Korean Soc Radiol 2020",
              "url": "https://doi.org/10.3348/jksr.2020.81.2.351"
            }
          ]
        }
      },
      {
        "id": "everything-else",
        "title": "Bones, soft tissue, abdomen, devices",
        "hang": {
          "layout": "1x2",
          "link": false,
          "panes": [
            {
              "study": "current",
              "words": [
                "pa",
                "ap",
                "frontal",
                "front"
              ]
            },
            {
              "study": "current",
              "words": [
                "lat",
                "lateral",
                "ll",
                "rl",
                "lld",
                "rld"
              ]
            }
          ]
        },
        "guide": {
          "say": "Ribs, clavicles, shoulders and spine. Soft tissue of the chest wall and the neck. Air below the diaphragm. Where do tubes, lines and devices end?"
        }
      },
      {
        "id": "sum-up",
        "title": "Sum up",
        "hang": {
          "layout": "1x2",
          "link": false,
          "panes": [
            {
              "study": "current",
              "words": [
                "pa",
                "ap",
                "frontal",
                "front"
              ]
            },
            {
              "study": "current",
              "words": [
                "lat",
                "lateral",
                "ll",
                "rl",
                "lld",
                "rld"
              ]
            }
          ]
        },
        "report": {
          "findings": "Chest, two views. [comparison].\nLungs and pleura: [lungs].\nHila, mediastinum and heart: [heart].\nBones, soft tissue and upper abdomen: [other].\nDevices: [devices].",
          "impression": "[impression]"
        },
        "guide": {
          "say": "Say what you found, where, and what changed since the prior. Answer the question that was asked."
        }
      }
    ]
  }
]);
