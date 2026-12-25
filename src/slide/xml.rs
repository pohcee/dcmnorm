//! A small, forgiving XML reader for the metadata slide scanners put in ImageDescription and XMP
//! (OME-XML, Philips DP XML, Leica SCN, Ventana iScan). Elements, attributes and text only;
//! namespaces are kept as written (`local_name` strips a prefix), comments, processing
//! instructions, DOCTYPE and CDATA markers are skipped (CDATA text is kept).

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Element {
    pub name: String,
    pub attributes: Vec<(String, String)>,
    pub children: Vec<Element>,
    pub text: String,
}

impl Element {
    pub fn local_name(&self) -> &str {
        self.name.rsplit(':').next().unwrap_or(&self.name)
    }

    /// An attribute by local name.
    pub fn attr(&self, name: &str) -> Option<&str> {
        self.attributes
            .iter()
            .find(|(key, _)| key == name || key.rsplit(':').next() == Some(name))
            .map(|(_, value)| value.as_str())
    }

    pub fn attr_f64(&self, name: &str) -> Option<f64> {
        self.attr(name)?.trim().parse().ok()
    }

    pub fn attr_u64(&self, name: &str) -> Option<u64> {
        self.attr(name)?.trim().parse().ok()
    }

    /// Direct children with this local name.
    pub fn children_named<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a Element> + 'a {
        self.children
            .iter()
            .filter(move |child| child.local_name() == name)
    }

    pub fn child(&self, name: &str) -> Option<&Element> {
        self.children
            .iter()
            .find(|child| child.local_name() == name)
    }

    /// Every descendant (depth first, document order) with this local name.
    pub fn descendants_named<'a>(&'a self, name: &'a str) -> Vec<&'a Element> {
        let mut found = Vec::new();
        fn walk<'a>(element: &'a Element, name: &str, found: &mut Vec<&'a Element>) {
            for child in &element.children {
                if child.local_name() == name {
                    found.push(child);
                }
                walk(child, name, found);
            }
        }
        walk(self, name, &mut found);
        found
    }

    pub fn find(&self, name: &str) -> Option<&Element> {
        if self.local_name() == name {
            return Some(self);
        }
        self.children.iter().find_map(|child| child.find(name))
    }

    pub fn trimmed_text(&self) -> &str {
        self.text.trim()
    }
}

/// Deepest element nesting accepted. The tree is walked (and dropped) recursively, so a
/// hostile document nested a million deep would overflow the stack.
const MAX_DEPTH: usize = 256;
/// Most elements accepted (OME-XML of a large multi-plane image has some tens of thousands).
const MAX_ELEMENTS: usize = 1_000_000;

/// Parses `text` into a synthetic root whose children are the document's top-level elements.
/// Returns `None` when there is no element at all, or when the document nests deeper than
/// [`MAX_DEPTH`] or holds more than [`MAX_ELEMENTS`] elements.
pub fn parse(text: &str) -> Option<Element> {
    let bytes = text.as_bytes();
    let mut stack: Vec<Element> = vec![Element {
        name: "#document".into(),
        ..Element::default()
    }];
    let mut pos = 0;
    let mut saw_element = false;
    let mut elements = 0usize;
    while pos < bytes.len() {
        if bytes[pos] != b'<' {
            let end = text[pos..].find('<').map_or(text.len(), |i| pos + i);
            if let Some(top) = stack.last_mut() {
                top.text.push_str(&unescape(&text[pos..end]));
            }
            pos = end;
            continue;
        }
        let rest = &text[pos..];
        if rest.starts_with("<!--") {
            pos += rest.find("-->").map_or(rest.len(), |i| i + 3);
            continue;
        }
        if rest.starts_with("<![CDATA[") {
            let end = rest.find("]]>").unwrap_or(rest.len());
            if let Some(top) = stack.last_mut() {
                top.text.push_str(&rest[9..end.max(9)]);
            }
            pos += (end + 3).min(rest.len());
            continue;
        }
        if rest.starts_with("<?") {
            pos += rest.find("?>").map_or(rest.len(), |i| i + 2);
            continue;
        }
        if rest.starts_with("<!") {
            pos += rest.find('>').map_or(rest.len(), |i| i + 1);
            continue;
        }
        let close = find_tag_end(rest)?;
        let inner = &rest[1..close];
        pos += close + 1;
        if let Some(name) = inner.strip_prefix('/') {
            let name = name.trim();
            // close up to the matching element (forgiving of unclosed children)
            if let Some(depth) = stack.iter().rposition(|e| e.name == name) {
                if depth == 0 {
                    continue;
                }
                while stack.len() > depth {
                    let done = stack.pop().expect("non-empty");
                    stack.last_mut().expect("root").children.push(done);
                }
            }
            continue;
        }
        let self_closing = inner.ends_with('/');
        let inner = inner.trim_end_matches('/');
        let (name, attributes) = parse_start(inner);
        saw_element = true;
        elements += 1;
        if elements > MAX_ELEMENTS {
            return None;
        }
        let element = Element {
            name,
            attributes,
            ..Element::default()
        };
        if self_closing {
            stack.last_mut().expect("root").children.push(element);
        } else {
            if stack.len() > MAX_DEPTH {
                return None;
            }
            stack.push(element);
        }
    }
    while stack.len() > 1 {
        let done = stack.pop().expect("non-empty");
        stack.last_mut().expect("root").children.push(done);
    }
    saw_element.then(|| stack.pop().expect("root"))
}

/// The index of the `>` that ends the tag starting at `rest[0]`, skipping quoted values.
fn find_tag_end(rest: &str) -> Option<usize> {
    let mut quote: Option<u8> = None;
    for (index, &byte) in rest.as_bytes().iter().enumerate().skip(1) {
        match quote {
            Some(q) if byte == q => quote = None,
            Some(_) => {}
            None if byte == b'"' || byte == b'\'' => quote = Some(byte),
            None if byte == b'>' => return Some(index),
            None => {}
        }
    }
    None
}

fn parse_start(inner: &str) -> (String, Vec<(String, String)>) {
    let inner = inner.trim();
    let name_end = inner
        .find(|c: char| c.is_whitespace())
        .unwrap_or(inner.len());
    let name = inner[..name_end].to_string();
    let mut attributes = Vec::new();
    let mut rest = &inner[name_end..];
    loop {
        rest = rest.trim_start();
        let Some(eq) = rest.find('=') else { break };
        let key = rest[..eq].trim().to_string();
        rest = rest[eq + 1..].trim_start();
        let Some(q) = rest.chars().next() else { break };
        if q == '"' || q == '\'' {
            let Some(end) = rest[1..].find(q) else { break };
            attributes.push((key, unescape(&rest[1..1 + end])));
            rest = &rest[end + 2..];
        } else {
            let end = rest.find(char::is_whitespace).unwrap_or(rest.len());
            attributes.push((key, unescape(&rest[..end])));
            rest = &rest[end..];
        }
    }
    (name, attributes)
}

pub fn unescape(text: &str) -> String {
    if !text.contains('&') {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        rest = &rest[amp..];
        // an entity is short: look no further than that (a long run of '&' stays linear)
        let window = &rest.as_bytes()[..rest.len().min(11)];
        let Some(semi) = window.iter().position(|&b| b == b';') else {
            out.push('&');
            rest = &rest[1..];
            continue;
        };
        let entity = &rest[1..semi];
        let replaced = match entity {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                u32::from_str_radix(&entity[2..], 16)
                    .ok()
                    .and_then(char::from_u32)
            }
            _ if entity.starts_with('#') => entity[1..].parse().ok().and_then(char::from_u32),
            _ => None,
        };
        match replaced {
            Some(c) => {
                out.push(c);
                rest = &rest[semi + 1..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_elements_attributes_and_text() {
        let root = parse(
            r#"<?xml version="1.0"?><!-- c --><a x="1" y='two &amp; three'><b>hi &lt;there&gt;</b><c/><ns:d k="v"/></a>"#,
        )
        .unwrap();
        let a = root.child("a").unwrap();
        assert_eq!(a.attr("x"), Some("1"));
        assert_eq!(a.attr("y"), Some("two & three"));
        assert_eq!(a.child("b").unwrap().text, "hi <there>");
        assert!(a.child("c").is_some());
        assert_eq!(a.child("d").unwrap().attr("k"), Some("v"));
        assert_eq!(root.descendants_named("b").len(), 1);
    }

    #[test]
    fn hostile_nesting_and_element_counts_are_refused() {
        // a million unclosed elements: refused, not a stack overflow when walked or dropped
        assert!(parse(&"<a>".repeat(1_000_000)).is_none());
        let deep = format!("{}{}", "<a>".repeat(MAX_DEPTH), "</a>".repeat(MAX_DEPTH));
        assert!(parse(&deep).is_some());
        assert!(parse(&"<a/>".repeat(MAX_ELEMENTS + 1)).is_none());
    }

    #[test]
    fn not_xml_is_none() {
        assert!(parse("Aperio Image Library |AppMag = 20").is_none());
    }
}
