use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn probe_mls() -> usize {
    std::mem::size_of::<openmls::prelude::Ciphersuite>()
}
