// The samples' texts. The names of the viewer's own buttons are those of its message catalogs (src/messages).
const WORDS = {
  en: {
    offer: "No study at hand? Open a made-up one with segments or a map:",
    making: "The images are being made...",
    failed: "The sample could not be made",
    about: "Made up in your browser. Nobody was scanned.",
    others: "Other samples:",
    own: "Open your own files",
    close: "Close this bar",
    organs: {
      name: "Body CT with organs",
      tips: [
        "Segments (left): hide, color and measure each organ.",
        "MPR / 3D: the same organs in every plane and in 3D.",
        "Segment (toolbar), Brush: paint on the image. Save downloads it as DICOM.",
      ],
    },
    flow: {
      name: "Perfusion maps",
      tips: [
        "The colors are blood flow, the bar their scale. Point at an organ to read its value.",
        "Maps (left): show the transit time in its place, or change colors, range and opacity.",
        "MPR / 3D: the map in every plane and in 3D. Measure an ellipse for the mean of a region.",
      ],
    },
    plan: {
      name: "Radiotherapy contours",
      tips: [
        "Segments (left): the targets and organs of an RT Structure Set.",
        "MPR / 3D: the contours in the other planes.",
        "Edit a copy (Segments), then Brush or Eraser: change a contour. Save downloads it as DICOM.",
      ],
    },
    slide: {
      name: "Tissue slide",
      tips: [
        "Zoom in: the areas are a tiled segmentation, every yellow nucleus an annotation.",
        "Point at a nucleus to read its area. Segments (left) hides a group.",
        "Segment (toolbar): paint with Brush, or outline with Shapes. Save downloads it as DICOM.",
      ],
    },
  },
  es: {
    offer: "¿No tiene un estudio a mano? Abra uno inventado con segmentos o un mapa:",
    making: "Creando las imágenes...",
    failed: "No se pudo crear el ejemplo",
    about: "Creado en su navegador. No se examinó a nadie.",
    others: "Otros ejemplos:",
    own: "Abrir sus propios archivos",
    close: "Cerrar esta barra",
    organs: {
      name: "TC del cuerpo con órganos",
      tips: [
        "Segmentos (izquierda): oculte, coloree y mida cada órgano.",
        "MPR / 3D: los mismos órganos en cada plano y en 3D.",
        "Segmento (barra de herramientas), Pincel: pinte sobre la imagen. Guardar lo descarga como DICOM.",
      ],
    },
    flow: {
      name: "Mapas de perfusión",
      tips: [
        "Los colores son el flujo sanguíneo; la barra, su escala. Señale un órgano para leer su valor.",
        "Mapas (izquierda): muestre el tiempo de tránsito en su lugar o cambie colores, rango y opacidad.",
        "MPR / 3D: el mapa en cada plano y en 3D. Mida una elipse para la media de una región.",
      ],
    },
    plan: {
      name: "Contornos de radioterapia",
      tips: [
        "Segmentos (izquierda): los blancos y órganos de un RT Structure Set.",
        "MPR / 3D: los contornos en los otros planos.",
        "Editar una copia (Segmentos) y luego Pincel o Borrador: cambie un contorno. Guardar lo descarga como DICOM.",
      ],
    },
    slide: {
      name: "Lámina de tejido",
      tips: [
        "Acérquese: las áreas son una segmentación en mosaicos; cada núcleo amarillo, una anotación.",
        "Señale un núcleo para leer su área. Segmentos (izquierda) oculta un grupo.",
        "Segmento (barra de herramientas): pinte con Pincel o delinee con Formas. Guardar lo descarga como DICOM.",
      ],
    },
  },
  fr: {
    offer: "Pas d'examen sous la main? Ouvrez-en un fictif avec des segments ou une carte\u00a0:",
    making: "Création des images...",
    failed: "L'exemple n'a pas pu être créé",
    about: "Créé dans votre navigateur. Personne n'a été examiné.",
    others: "Autres exemples\u00a0:",
    own: "Ouvrir vos propres fichiers",
    close: "Fermer cette barre",
    organs: {
      name: "TDM du corps avec organes",
      tips: [
        "Segments (à gauche)\u00a0: masquez, colorez et mesurez chaque organe.",
        "MPR / 3D\u00a0: les mêmes organes dans chaque plan et en 3D.",
        "Segment (barre d'outils), Pinceau\u00a0: peignez sur l'image. Enregistrer télécharge le tout en DICOM.",
      ],
    },
    flow: {
      name: "Cartes de perfusion",
      tips: [
        "Les couleurs sont le débit sanguin, la barre leur échelle. Pointez un organe pour lire sa valeur.",
        "Cartes (à gauche)\u00a0: affichez le temps de transit à la place, ou changez couleurs, plage et opacité.",
        "MPR / 3D\u00a0: la carte dans chaque plan et en 3D. Mesurez une ellipse pour la moyenne d'une région.",
      ],
    },
    plan: {
      name: "Contours de radiothérapie",
      tips: [
        "Segments (à gauche)\u00a0: les cibles et les organes d'un RT Structure Set.",
        "MPR / 3D\u00a0: les contours dans les autres plans.",
        "Modifier une copie (Segments), puis Pinceau ou Gomme\u00a0: changez un contour. Enregistrer le télécharge en DICOM.",
      ],
    },
    slide: {
      name: "Lame de tissu",
      tips: [
        "Zoomez\u00a0: les zones sont une segmentation en tuiles, chaque noyau jaune une annotation.",
        "Pointez un noyau pour lire son aire. Segments (à gauche) masque un groupe.",
        "Segment (barre d'outils)\u00a0: peignez avec Pinceau ou tracez avec Formes. Enregistrer télécharge le tout en DICOM.",
      ],
    },
  },
  pt: {
    offer: "Sem um estudo à mão? Abra um inventado com segmentos ou um mapa:",
    making: "Criando as imagens...",
    failed: "Não foi possível criar o exemplo",
    about: "Criado no seu navegador. Ninguém foi examinado.",
    others: "Outros exemplos:",
    own: "Abrir seus próprios arquivos",
    close: "Fechar esta barra",
    organs: {
      name: "TC do corpo com órgãos",
      tips: [
        "Segmentos (à esquerda): oculte, colora e meça cada órgão.",
        "MPR / 3D: os mesmos órgãos em cada plano e em 3D.",
        "Segmento (barra de ferramentas), Pincel: pinte sobre a imagem. Salvar baixa em DICOM.",
      ],
    },
    flow: {
      name: "Mapas de perfusão",
      tips: [
        "As cores são o fluxo sanguíneo; a barra, a escala. Aponte para um órgão para ler seu valor.",
        "Mapas (à esquerda): mostre o tempo de trânsito no lugar ou altere cores, faixa e opacidade.",
        "MPR / 3D: o mapa em cada plano e em 3D. Meça uma elipse para a média de uma região.",
      ],
    },
    plan: {
      name: "Contornos de radioterapia",
      tips: [
        "Segmentos (à esquerda): os alvos e órgãos de um RT Structure Set.",
        "MPR / 3D: os contornos nos outros planos.",
        "Editar uma cópia (Segmentos) e depois Pincel ou Borracha: altere um contorno. Salvar baixa em DICOM.",
      ],
    },
    slide: {
      name: "Lâmina de tecido",
      tips: [
        "Amplie: as áreas são uma segmentação em blocos; cada núcleo amarelo, uma anotação.",
        "Aponte para um núcleo para ler sua área. Segmentos (à esquerda) oculta um grupo.",
        "Segmento (barra de ferramentas): pinte com Pincel ou contorne com Formas. Salvar baixa em DICOM.",
      ],
    },
  },
};

/** In the language of a code such as "es-419"; another one than these four: English. */
export const words = (language) => WORDS[String(language || "en").slice(0, 2).toLowerCase()] || WORDS.en;
