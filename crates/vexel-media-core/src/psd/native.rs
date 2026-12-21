use super::{CroppedLayerRgba, PsdLayerInfo, MAX_LAYER_ENTRIES};
use flate2::read::ZlibDecoder;
use std::{io::Read, ops::Range};
use vexel_kernel::{KernelError, KernelResult};

fn invalid(message: &str) -> KernelError {
    KernelError::InvalidArgument(format!("PSD: {message}"))
}

struct Reader<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, pos: 0 }
    }

    fn take(&mut self, len: usize) -> KernelResult<&'a [u8]> {
        let end = self
            .pos
            .checked_add(len)
            .ok_or_else(|| invalid("length overflow"))?;
        let result = self
            .bytes
            .get(self.pos..end)
            .ok_or_else(|| invalid("truncated section"))?;
        self.pos = end;
        Ok(result)
    }

    fn peek(&self, len: usize) -> Option<&'a [u8]> {
        let end = self.pos.checked_add(len)?;
        self.bytes.get(self.pos..end)
    }

    fn byte(&mut self) -> KernelResult<u8> {
        Ok(self.take(1)?[0])
    }

    fn u16(&mut self) -> KernelResult<u16> {
        Ok(u16::from_be_bytes(self.take(2)?.try_into().unwrap()))
    }

    fn u32(&mut self) -> KernelResult<u32> {
        Ok(u32::from_be_bytes(self.take(4)?.try_into().unwrap()))
    }

    fn len(&mut self, wide: bool) -> KernelResult<usize> {
        let value = if wide {
            u64::from_be_bytes(self.take(8)?.try_into().unwrap())
        } else {
            self.u32()? as u64
        };
        usize::try_from(value).map_err(|_| invalid("section too large"))
    }

    fn section(&mut self, wide: bool) -> KernelResult<&'a [u8]> {
        let len = self.len(wide)?;
        self.take(len)
    }

    fn remaining(&self) -> usize {
        self.bytes.len().saturating_sub(self.pos)
    }
}

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
struct Rect {
    top: i32,
    left: i32,
    bottom: i32,
    right: i32,
}

impl Rect {
    fn read(r: &mut Reader) -> KernelResult<Self> {
        Ok(Self {
            top: r.u32()? as i32,
            left: r.u32()? as i32,
            bottom: r.u32()? as i32,
            right: r.u32()? as i32,
        })
    }

    fn width(self) -> usize {
        (i64::from(self.right) - i64::from(self.left)).max(0) as usize
    }

    fn height(self) -> usize {
        (i64::from(self.bottom) - i64::from(self.top)).max(0) as usize
    }

    fn is_empty(self) -> bool {
        self.width() == 0 || self.height() == 0
    }

    fn offset_by(self, dx: i32, dy: i32) -> Self {
        Self {
            top: self.top.saturating_add(dy),
            left: self.left.saturating_add(dx),
            bottom: self.bottom.saturating_add(dy),
            right: self.right.saturating_add(dx),
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct Mask {
    rect: Rect,
    default: u8,
    flags: u8,
}

impl Mask {
    #[inline]
    fn is_disabled(self) -> bool {
        (self.flags & 2) != 0
    }

    #[inline]
    fn is_inverted(self) -> bool {
        (self.flags & 4) != 0
    }

    #[inline]
    fn effective_default(self) -> u8 {
        if self.is_inverted() {
            255u8.saturating_sub(self.default)
        } else {
            self.default
        }
    }
}

struct Channel {
    id: i16,
    data: Range<usize>,
}

pub(super) struct NativeLayer {
    rect: Rect,
    name: String,
    opacity: u8,
    clipping: bool,
    visible: bool,
    effective_visible: bool,
    blend: &'static str,
    group_path: Vec<String>,
    divider: u32,
    channels: Vec<Channel>,
    mask: Option<Mask>,
    real_mask: Option<Mask>,
    solid_color: Option<[u8; 3]>,
    vector_mask: Option<VectorMask>,
}

impl NativeLayer {
    pub(super) fn opacity(&self) -> u8 {
        self.opacity
    }

    pub(super) fn is_clipping_mask(&self) -> bool {
        self.clipping
    }

    pub(super) fn blend_mode(&self) -> &'static str {
        self.blend
    }

    pub(super) fn effective_visible(&self) -> bool {
        self.effective_visible
    }
}

pub(super) struct NativePsd {
    bytes: Vec<u8>,
    width: u32,
    height: u32,
    depth: u16,
    mode: u16,
    wide: bool,
    layers: Vec<NativeLayer>,
}

fn blend_name(key: &[u8]) -> &'static str {
    match key {
        b"pass" => "PassThrough",
        b"diss" => "Dissolve",
        b"dark" => "Darken",
        b"mul " => "Multiply",
        b"idiv" => "ColorBurn",
        b"lbrn" => "LinearBurn",
        b"dkCl" => "DarkerColor",
        b"lite" => "Lighten",
        b"scrn" => "Screen",
        b"div " => "ColorDodge",
        b"lddg" => "LinearDodge",
        b"lgCl" => "LighterColor",
        b"over" => "Overlay",
        b"sLit" => "SoftLight",
        b"hLit" => "HardLight",
        b"vLit" => "VividLight",
        b"lLit" => "LinearLight",
        b"pLit" => "PinLight",
        b"hMix" => "HardMix",
        b"diff" => "Difference",
        b"smud" => "Exclusion",
        b"fsub" => "Subtract",
        b"fdiv" => "Divide",
        b"hue " => "Hue",
        b"sat " => "Saturation",
        b"colr" => "Color",
        b"lum " => "Luminosity",
        _ => "Normal",
    }
}

fn is_psb_64bit_key(key: &[u8]) -> bool {
    matches!(
        key,
        b"LMsk"
            | b"Lr16"
            | b"Lr32"
            | b"Layr"
            | b"Mt16"
            | b"Mt32"
            | b"Mtrn"
            | b"Alph"
            | b"FMsk"
            | b"lnk2"
            | b"lnk3"
            | b"lnkE"
            | b"FEid"
            | b"FXid"
            | b"PxSD"
            | b"cinf"
            | b"pths"
            | b"extn"
            | b"Txt2"
    )
}

fn is_tag_sig(sig: &[u8]) -> bool {
    sig == b"8BIM" || sig == b"8B64"
}

/// Reads an Additional Layer Information tagged block, tolerating both 2-byte and 4-byte
/// zero-padding between consecutive tagged blocks. Returns `Ok(None)` when the remaining
/// slice has only trailing padding or no valid tag signature.
fn next_tag<'a>(r: &mut Reader<'a>, wide: bool) -> KernelResult<Option<(&'a [u8], &'a [u8])>> {
    // Skip up to 3 zero alignment bytes if needed to reach the next 8BIM/8B64 signature.
    let mut skipped = 0usize;
    while r.remaining() >= 4 && skipped < 4 {
        let sig = r.peek(4).unwrap();
        if is_tag_sig(sig) {
            break;
        }
        if sig[0] == 0 {
            r.take(1)?;
            skipped += 1;
        } else {
            return Ok(None);
        }
    }
    if r.remaining() < 12 {
        return Ok(None);
    }
    let sig = r.peek(4).unwrap();
    if !is_tag_sig(sig) {
        return Ok(None);
    }
    let signature = r.take(4)?;
    let key = r.take(4)?;
    let long = signature == b"8B64" || (wide && is_psb_64bit_key(key));
    let len_bytes = if long { 8 } else { 4 };
    if r.remaining() < len_bytes {
        return Ok(None);
    }
    let data_len = r.len(long)?;
    if data_len > r.remaining() {
        return Ok(None);
    }
    let data = r.take(data_len)?;
    // Always advance past odd-byte padding; any extra 2-byte alignment to 4 bytes is
    // absorbed cleanly on the next call by the leading-zero check above.
    if data.len() % 2 != 0 && r.remaining() > 0 {
        r.take(1)?;
    }
    Ok(Some((key, data)))
}

fn mask_params_byte_len(param_flags: u8) -> usize {
    let mut n = 1usize; // the param_flags byte itself
    if (param_flags & 1) != 0 {
        n += 1; // user mask density
    }
    if (param_flags & 2) != 0 {
        n += 8; // user mask feather (f64)
    }
    if (param_flags & 4) != 0 {
        n += 1; // vector mask density
    }
    if (param_flags & 8) != 0 {
        n += 8; // vector mask feather (f64)
    }
    n
}

fn parse_mask_data(
    mask_data: &[u8],
    layer_rect: Rect,
    has_real_mask_channel: bool,
) -> KernelResult<(Option<Mask>, Option<Mask>)> {
    if mask_data.len() < 18 {
        return Ok((None, None));
    }
    let mut mr = Reader::new(mask_data);
    let mut mask_rect = Rect::read(&mut mr)?;
    let default = mr.byte()?;
    let flags = mr.byte()?;
    if (flags & 1) != 0 {
        mask_rect = mask_rect.offset_by(layer_rect.left, layer_rect.top);
    }
    let primary = Some(Mask {
        rect: mask_rect,
        default,
        flags,
    });

    // Only parse real_mask when channel -3 actually exists and enough bytes follow.
    // Otherwise bytes after offset 18 are either 2-byte padding (size==20) or mask
    // parameters (density/feather when flags & 16 != 0), never a second Mask rect.
    if !has_real_mask_channel || mask_data.len() < 36 {
        return Ok((primary, None));
    }

    let real_offset = if (flags & 16) != 0 {
        // Handle both orderings seen across Photoshop versions:
        // (a) params at byte 18, then real_flags(1) + real_default(1) + real_rect(16)
        // (b) real_*(18) at byte 18..36, then params at byte 36..
        let p_at_18 = mask_data[18];
        let params_len_18 = mask_params_byte_len(p_at_18);
        let p_at_36_valid = mask_data.len() > 36
            && (mask_data[36] & !0x0F) == 0
            && 36 + mask_params_byte_len(mask_data[36]) <= mask_data.len();
        let p_at_18_valid =
            (p_at_18 & !0x0F) == 0 && 18 + params_len_18 + 18 <= mask_data.len();
        if p_at_36_valid && !p_at_18_valid {
            18
        } else if p_at_18_valid && !p_at_36_valid {
            18 + params_len_18
        } else if p_at_36_valid {
            18
        } else {
            18
        }
    } else {
        18
    };

    if real_offset + 18 > mask_data.len() {
        return Ok((primary, None));
    }
    let mut rr = Reader::new(&mask_data[real_offset..real_offset + 18]);
    let real_flags = rr.byte()?;
    let real_default = rr.byte()?;
    let mut real_rect = Rect::read(&mut rr)?;
    if (real_flags & 1) != 0 {
        real_rect = real_rect.offset_by(layer_rect.left, layer_rect.top);
    }
    let real_mask = Some(Mask {
        rect: real_rect,
        default: real_default,
        flags: real_flags,
    });
    Ok((primary, real_mask))
}

fn parse_records(data: &[u8], offset: usize, wide: bool) -> KernelResult<Vec<NativeLayer>> {
    if data.is_empty() {
        return Ok(Vec::new());
    }
    let mut r = Reader::new(data);
    if r.remaining() < 2 {
        return Ok(Vec::new());
    }
    let count = (r.u16()? as i16).unsigned_abs() as usize;
    let mut records = Vec::with_capacity(count);
    for _ in 0..count {
        let rect = Rect::read(&mut r)?;
        let ch_count = r.u16()? as usize;
        let mut channels = Vec::with_capacity(ch_count);
        for _ in 0..ch_count {
            let id = r.u16()? as i16;
            let len = r.len(wide)?;
            channels.push(Channel { id, data: 0..len });
        }
        if r.take(4)? != b"8BIM" {
            return Err(invalid("invalid layer signature"));
        }
        let blend = blend_name(r.take(4)?);
        let mut opacity = r.byte()?;
        let clipping = r.byte()? != 0;
        let visible = (r.byte()? & 2) == 0;
        r.byte()?; // filler

        let mut extra = Reader::new(r.section(false)?);
        let mask_data = extra.section(false)?;
        let has_real_mask_ch = channels.iter().any(|c| c.id == -3);
        let (mask, real_mask) = parse_mask_data(mask_data, rect, has_real_mask_ch)?;

        // Blending ranges
        extra.section(false)?;

        // Pascal string layer name padded to multiple of 4 bytes
        let name_len = extra.byte()? as usize;
        let mut name = String::from_utf8_lossy(extra.take(name_len)?).into_owned();
        let pad = (4 - (name_len + 1) % 4) % 4;
        if pad > 0 && extra.remaining() >= pad {
            extra.take(pad)?;
        }

        let mut divider = 0u32;
        let mut solid_color = None;
        let mut vector_mask = None;
        let mut fill_opacity = 255u8;

        while let Some((key, block_data)) = next_tag(&mut extra, wide)? {
            let mut block = Reader::new(block_data);
            match key {
                b"luni" => {
                    if block.remaining() >= 4 {
                        let len = block.u32()? as usize;
                        if len <= block.remaining() / 2 {
                            let units = block
                                .take(len * 2)?
                                .chunks_exact(2)
                                .map(|b| u16::from_be_bytes([b[0], b[1]]))
                                .collect::<Vec<_>>();
                            name = String::from_utf16_lossy(&units);
                        }
                    }
                }
                b"lsct" | b"lsdk" => {
                    if block.remaining() >= 4 {
                        let d = block.u32()?;
                        if d != 0 || divider == 0 {
                            divider = d;
                        }
                    }
                }
                b"iOpa" => {
                    if !block_data.is_empty() {
                        fill_opacity = block_data[0];
                    }
                }
                b"SoCo" => {
                    solid_color = solid_color_rgb(block_data);
                }
                b"vmsk" | b"vsms" => {
                    vector_mask = VectorMask::parse(block_data);
                }
                _ => {}
            }
        }

        if fill_opacity < 255 {
            opacity = ((opacity as u16 * fill_opacity as u16 + 127) / 255) as u8;
        }

        records.push(NativeLayer {
            rect,
            name: name.trim_end_matches('\0').to_owned(),
            opacity,
            clipping,
            visible,
            effective_visible: visible,
            blend,
            group_path: Vec::new(),
            divider,
            channels,
            mask,
            real_mask,
            solid_color,
            vector_mask,
        });
    }

    for layer in &mut records {
        for channel in &mut layer.channels {
            let start = r.pos;
            r.take(channel.data.end)?;
            channel.data = offset + start..offset + r.pos;
        }
    }

    // Photoshop stores layers bottom-to-top; reverse so index 0 is the topmost layer.
    records.reverse();

    // Flatten folder markers (1=open, 2=closed, 3=bounding divider) into group_path,
    // effective_visible, and inherited group opacity.
    let mut groups: Vec<(String, bool, u8)> = Vec::new();
    records.retain_mut(|layer| match layer.divider {
        1 | 2 => {
            groups.push((layer.name.clone(), layer.visible, layer.opacity));
            false
        }
        3 => {
            groups.pop();
            false
        }
        _ => {
            layer.group_path = groups.iter().map(|(name, _, _)| name.clone()).collect();
            layer.effective_visible = layer.visible && groups.iter().all(|(_, vis, _)| *vis);
            let mut eff_op = layer.opacity as u32;
            for (_, _, g_op) in &groups {
                if *g_op < 255 {
                    eff_op = (eff_op * (*g_op as u32) + 127) / 255;
                }
            }
            layer.opacity = eff_op as u8;
            true
        }
    });

    Ok(records)
}

impl NativePsd {
    pub(super) fn parse(bytes: Vec<u8>) -> KernelResult<Self> {
        let mut r = Reader::new(&bytes);
        if r.take(4)? != b"8BPS" {
            return Err(invalid("invalid signature"));
        }
        let version = r.u16()?;
        if !matches!(version, 1 | 2) {
            return Err(invalid("unsupported version"));
        }
        let wide = version == 2;
        r.take(8)?; // 6 reserved + 2 channels
        let height = r.u32()?;
        let width = r.u32()?;
        let depth = r.u16()?;
        let mode = r.u16()?;
        if width == 0 || height == 0 || !matches!(depth, 8 | 16) || !matches!(mode, 1 | 3 | 4) {
            return Err(invalid("unsupported layer canvas, depth or color mode"));
        }
        // Color Mode Data + Image Resources
        r.section(false)?;
        r.section(false)?;
        // Layer and Mask Information
        let section = r.section(wide)?;
        let mut layers = Vec::new();
        if !section.is_empty() {
            let mut lr = Reader::new(section);
            let main = if lr.remaining() >= if wide { 8 } else { 4 } {
                let slice = lr.section(wide)?;
                if slice.len() % 2 != 0 && lr.remaining() > 0 {
                    let _ = lr.take(1);
                }
                slice
            } else {
                &[]
            };
            let mut selected = main;

            // Only scan Global Layer Mask Info + Global Additional Layer Information when
            // main Layer Info is empty (common in 16-bit PSDs) or depth == 16 (Lr16).
            if (selected.is_empty() || depth == 16) && lr.remaining() >= 4 {
                let glmi_len = lr.u32()? as usize;
                if glmi_len <= lr.remaining() {
                    let _ = lr.take(glmi_len);
                    while let Ok(Some((key, data))) = next_tag(&mut lr, wide) {
                        if (depth == 16 && key == b"Lr16" && !data.is_empty())
                            || (selected.is_empty() && key == b"Layr" && !data.is_empty())
                        {
                            selected = data;
                            break;
                        }
                    }
                }
            }

            if !selected.is_empty() {
                let offset = selected.as_ptr() as usize - bytes.as_ptr() as usize;
                layers = parse_records(selected, offset, wide)?;
            }
        }
        Ok(Self {
            bytes,
            width,
            height,
            depth,
            mode,
            wide,
            layers,
        })
    }

    pub(super) fn width(&self) -> u32 {
        self.width
    }

    pub(super) fn height(&self) -> u32 {
        self.height
    }

    pub(super) fn layers(&self) -> &[NativeLayer] {
        &self.layers
    }

    fn effective_display_rect(&self, layer: &NativeLayer) -> Rect {
        if !layer.rect.is_empty() {
            return layer.rect;
        }
        if layer.solid_color.is_some() {
            // If an enabled raster mask hides everything outside its rect, use its tight rect.
            let active_mask = active_primary_mask(layer);
            if let Some(m) = active_mask {
                if m.effective_default() == 0 {
                    return m.rect;
                }
            }
            if let Some(vec_mask) = &layer.vector_mask {
                if !vec_mask.invert {
                    if let Some(bb) = vec_mask.pixel_bounds(self.width, self.height) {
                        return bb;
                    }
                }
            }
            return Rect {
                top: 0,
                left: 0,
                bottom: self.height as i32,
                right: self.width as i32,
            };
        }
        layer.rect
    }

    pub(super) fn layer_infos(&self) -> (usize, Vec<PsdLayerInfo>, bool) {
        let count = self.layers.len();
        let list = self
            .layers
            .iter()
            .take(MAX_LAYER_ENTRIES)
            .enumerate()
            .map(|(index, l)| {
                let disp_rect = self.effective_display_rect(l);
                PsdLayerInfo {
                    index,
                    name: l.name.clone(),
                    width: disp_rect.width() as u32,
                    height: disp_rect.height() as u32,
                    visible: l.effective_visible,
                    self_visible: l.visible,
                    opacity: l.opacity,
                    blend_mode: l.blend.to_string(),
                    group_path: l.group_path.clone(),
                    clipping_mask: l.clipping,
                }
            })
            .collect();
        (count, list, count > MAX_LAYER_ENTRIES)
    }

    pub(super) fn decode_crop(
        &self,
        idx: usize,
        preview_w: u32,
        preview_h: u32,
    ) -> KernelResult<Option<CroppedLayerRgba>> {
        let layer = self
            .layers
            .get(idx)
            .ok_or_else(|| invalid("invalid layer index"))?;
        if preview_w == 0 || preview_h == 0 {
            return Ok(None);
        }

        // Fast short-circuit: if the active mask is empty (0x0) and hides everything, skip decoding.
        if let Some(active_m) = active_primary_mask(layer) {
            if active_m.rect.is_empty() && active_m.effective_default() == 0 {
                return Ok(None);
            }
        }

        let rect = self.effective_display_rect(layer);
        if rect.is_empty() {
            return Ok(None);
        }

        let x0 = scale_bound(rect.left, self.width, preview_w, false);
        let x1 = scale_bound(rect.right, self.width, preview_w, true);
        let y0 = scale_bound(rect.top, self.height, preview_h, false);
        let y1 = scale_bound(rect.bottom, self.height, preview_h, true);
        if x0 >= x1 || y0 >= y1 {
            return Ok(None);
        }
        let w = x1 - x0;
        let h = y1 - y0;
        let count = w
            .checked_mul(h)
            .ok_or_else(|| invalid("preview too large"))?;
        let mut pixels = vec![
            0u8;
            count
                .checked_mul(4)
                .ok_or_else(|| invalid("preview too large"))?
        ];
        for p in pixels.chunks_exact_mut(4) {
            p[3] = 255;
        }

        let xs: Vec<i64> = (x0..x1)
            .map(|x| {
                source_coordinate(x, self.width, preview_w)
                    .clamp(rect.left as i64, rect.right as i64 - 1)
            })
            .collect();
        let ys: Vec<i64> = (y0..y1)
            .map(|y| {
                source_coordinate(y, self.height, preview_h)
                    .clamp(rect.top as i64, rect.bottom as i64 - 1)
            })
            .collect();

        let mut has_color = layer.solid_color.is_some();
        if let Some(color) = layer.solid_color {
            for p in pixels.chunks_exact_mut(4) {
                p[..3].copy_from_slice(&color);
            }
        }

        let mut black: Option<Vec<u8>> = None;
        let mut mask_values: Option<(Vec<u8>, bool)> = None;
        let mut real_mask_values: Option<(Vec<u8>, bool)> = None;
        let mut has_raster_alpha = false;

        for channel in &layer.channels {
            match channel.id {
                -2 => {
                    let Some(m) = layer.mask else { continue };
                    if m.is_disabled() {
                        continue;
                    }
                    let samples = if m.rect.is_empty() || channel.data.len() < 2 {
                        vec![m.default; count]
                    } else {
                        sample_plane(
                            &self.bytes[channel.data.clone()],
                            self.wide,
                            self.depth,
                            m.rect,
                            &xs,
                            &ys,
                            m.default,
                        )?
                    };
                    mask_values = Some((samples, m.is_inverted()));
                    continue;
                }
                -3 => {
                    let Some(m) = layer.real_mask else { continue };
                    if m.is_disabled() {
                        continue;
                    }
                    let samples = if m.rect.is_empty() || channel.data.len() < 2 {
                        vec![m.default; count]
                    } else {
                        sample_plane(
                            &self.bytes[channel.data.clone()],
                            self.wide,
                            self.depth,
                            m.rect,
                            &xs,
                            &ys,
                            m.default,
                        )?
                    };
                    real_mask_values = Some((samples, m.is_inverted()));
                    continue;
                }
                -1 | 0..=3 => {}
                _ => continue,
            }

            if channel.id >= 0
                && ((self.mode == 1 && channel.id != 0) || (self.mode == 3 && channel.id == 3))
            {
                continue;
            }
            if layer.rect.is_empty() || channel.data.len() < 2 {
                continue;
            }

            let samples = sample_plane(
                &self.bytes[channel.data.clone()],
                self.wide,
                self.depth,
                layer.rect,
                &xs,
                &ys,
                0,
            )?;

            if channel.id == 3 {
                black = Some(samples);
                continue;
            }
            if channel.id == -1 {
                has_raster_alpha = true;
            }
            if channel.id >= 0 {
                has_color = true;
            }
            for (pixel, value) in pixels.chunks_exact_mut(4).zip(samples) {
                match channel.id {
                    -1 => pixel[3] = value,
                    0 if self.mode == 1 => pixel[..3].fill(value),
                    0..=2 => pixel[channel.id as usize] = value,
                    _ => {}
                }
            }
        }

        if !has_color {
            return Ok(None);
        }

        // CMYK inverted ink conversion when raster CMYK channels were decoded
        if self.mode == 4 && layer.solid_color.is_none() {
            if let Some(k_plane) = black {
                for (pixel, k) in pixels.chunks_exact_mut(4).zip(k_plane) {
                    for c in &mut pixel[..3] {
                        *c = ((*c as u16 * k as u16 + 127) / 255) as u8;
                    }
                }
            }
        }

        // In Adobe PSD spec, channel -2 already stores the effective combined mask
        // (user mask + vector mask when both exist); channel -3 is the fallback raw user mask.
        let applied_raster_mask = if let Some((mask, invert)) = mask_values.or(real_mask_values) {
            for (pixel, value) in pixels.chunks_exact_mut(4).zip(mask) {
                let effective = if invert { 255 - value } else { value };
                pixel[3] = ((pixel[3] as u16 * effective as u16 + 127) / 255) as u8;
            }
            true
        } else {
            false
        };

        // Only rasterize vector mask as a fallback when Photoshop did NOT already provide
        // a rasterized mask (-2/-3) or transparency channel (-1).
        if !applied_raster_mask && !has_raster_alpha {
            if let Some(vector) = &layer.vector_mask {
                for (y, &sy) in ys.iter().enumerate() {
                    let ny = (sy as f64 + 0.5) / self.height as f64;
                    for (x, &sx) in xs.iter().enumerate() {
                        let nx = (sx as f64 + 0.5) / self.width as f64;
                        if !vector.contains(nx, ny) {
                            pixels[(y * w + x) * 4 + 3] = 0;
                        }
                    }
                }
            }
        }

        // Drop completely transparent crops so cache memory & compositing stay minimal.
        if !pixels.chunks_exact(4).any(|p| p[3] > 0) {
            return Ok(None);
        }

        Ok(Some(CroppedLayerRgba {
            x0,
            y0,
            w,
            h,
            pixels,
        }))
    }
}

fn active_primary_mask(layer: &NativeLayer) -> Option<Mask> {
    if let Some(m) = layer.mask {
        if !m.is_disabled() && layer.channels.iter().any(|c| c.id == -2) {
            return Some(m);
        }
    }
    if let Some(m) = layer.real_mask {
        if !m.is_disabled() && layer.channels.iter().any(|c| c.id == -3) {
            return Some(m);
        }
    }
    None
}

type Point = [f64; 2];

struct Subpath {
    points: Vec<Point>,
    /// 0 = exclude/XOR, 1 = combine/union, 2 = subtract, 3 = intersect
    operation: u16,
}

struct VectorMask {
    paths: Vec<Subpath>,
    invert: bool,
}

impl VectorMask {
    fn parse(data: &[u8]) -> Option<Self> {
        let flags = u32::from_be_bytes(data.get(4..8)?.try_into().ok()?);
        // bit 2 (4) = vector mask disabled
        if (flags & 4) != 0 {
            return None;
        }
        let mut invert = (flags & 1) != 0;
        let mut paths = Vec::new();
        let mut records = data.get(8..)?.chunks_exact(26);
        while let Some(record) = records.next() {
            let kind = u16::from_be_bytes(record[..2].try_into().ok()?);
            match kind {
                8 => {
                    // Initial fill rule record: 1 means fill starts with all pixels
                    let initial_fill = u16::from_be_bytes(record[2..4].try_into().ok()?);
                    if initial_fill != 0 {
                        invert = !invert;
                    }
                }
                0 => {
                    // Closed subpath length record
                    let count = u16::from_be_bytes(record[2..4].try_into().ok()?) as usize;
                    let op_raw = i16::from_be_bytes(record[4..6].try_into().ok()?);
                    let operation = match op_raw {
                        0 => 0, // exclude / XOR
                        2 => 2, // subtract
                        3 => 3, // intersect
                        _ => 1, // combine / union (includes 1 and -1)
                    };
                    let mut knots = Vec::<[Point; 3]>::with_capacity(count);
                    for _ in 0..count {
                        let knot = records.next()?;
                        let k = u16::from_be_bytes(knot[..2].try_into().ok()?);
                        if !matches!(k, 1 | 2) {
                            return None;
                        }
                        let mut points = [[0.0; 2]; 3];
                        for (point, pair) in points.iter_mut().zip(knot[2..].chunks_exact(8)) {
                            point[1] =
                                i32::from_be_bytes(pair[..4].try_into().ok()?) as f64 / 16_777_216.0;
                            point[0] =
                                i32::from_be_bytes(pair[4..].try_into().ok()?) as f64 / 16_777_216.0;
                        }
                        knots.push(points);
                    }
                    if knots.len() < 2 {
                        continue;
                    }
                    let mut points = Vec::with_capacity(knots.len() * 12);
                    for (a, b) in knots.iter().zip(knots.iter().cycle().skip(1)) {
                        // Straight line segment optimization when control handles coincide with anchors
                        let is_straight = (a[1][0] - a[2][0]).abs() < 1e-6
                            && (a[1][1] - a[2][1]).abs() < 1e-6
                            && (b[0][0] - b[1][0]).abs() < 1e-6
                            && (b[0][1] - b[1][1]).abs() < 1e-6;
                        if is_straight {
                            points.push(a[1]);
                        } else {
                            for step in 0..12 {
                                let t = step as f64 / 12.0;
                                let s = 1.0 - t;
                                let mut pt = [0.0; 2];
                                for axis in 0..2 {
                                    pt[axis] = s * s * s * a[1][axis]
                                        + 3.0 * s * s * t * a[2][axis]
                                        + 3.0 * s * t * t * b[0][axis]
                                        + t * t * t * b[1][axis];
                                }
                                points.push(pt);
                            }
                        }
                    }
                    paths.push(Subpath { points, operation });
                }
                3 => {
                    // Open subpath length record: skip its knot records cleanly
                    let count = u16::from_be_bytes(record[2..4].try_into().ok()?) as usize;
                    for _ in 0..count {
                        let _ = records.next()?;
                    }
                }
                _ => {}
            }
        }
        if paths.is_empty() {
            return None;
        }
        Some(Self { paths, invert })
    }

    fn pixel_bounds(&self, width: u32, height: u32) -> Option<Rect> {
        let mut min_x = f64::INFINITY;
        let mut max_x = f64::NEG_INFINITY;
        let mut min_y = f64::INFINITY;
        let mut max_y = f64::NEG_INFINITY;
        for sp in &self.paths {
            for p in &sp.points {
                min_x = min_x.min(p[0]);
                max_x = max_x.max(p[0]);
                min_y = min_y.min(p[1]);
                max_y = max_y.max(p[1]);
            }
        }
        if !min_x.is_finite() || !max_x.is_finite() {
            return None;
        }
        let left = (min_x * width as f64).floor().clamp(0.0, width as f64) as i32;
        let right = (max_x * width as f64).ceil().clamp(0.0, width as f64) as i32;
        let top = (min_y * height as f64).floor().clamp(0.0, height as f64) as i32;
        let bottom = (max_y * height as f64).ceil().clamp(0.0, height as f64) as i32;
        Some(Rect {
            top,
            left,
            bottom,
            right,
        })
    }

    fn contains(&self, x: f64, y: f64) -> bool {
        let mut inside = self.invert;
        for sp in &self.paths {
            let hit = point_in_polygon(&sp.points, x, y);
            match sp.operation {
                0 => inside ^= hit,
                2 => {
                    if hit {
                        inside = false;
                    }
                }
                3 => {
                    inside = inside && hit;
                }
                _ => {
                    if hit {
                        inside = true;
                    }
                }
            }
        }
        inside
    }
}

fn point_in_polygon(points: &[Point], x: f64, y: f64) -> bool {
    let mut inside = false;
    for (a, b) in points.iter().zip(points.iter().cycle().skip(1)) {
        if (a[1] > y) != (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0] {
            inside = !inside;
        }
    }
    inside
}

fn solid_color_rgb(data: &[u8]) -> Option<[u8; 3]> {
    // Photoshop color descriptors store zero-length 4-byte IDs followed by 'doub' f64 values.
    fn component(data: &[u8], key: &[u8; 4]) -> Option<f64> {
        for item in data.windows(20) {
            if item[..4] == [0; 4] && &item[4..8] == key && &item[8..12] == b"doub" {
                let value = f64::from_be_bytes(item[12..20].try_into().ok()?);
                if value.is_finite() {
                    return Some(value);
                }
            }
        }
        None
    }

    // RGB descriptor
    if let (Some(r), Some(g), Some(b)) = (
        component(data, b"Rd  "),
        component(data, b"Grn "),
        component(data, b"Bl  "),
    ) {
        return Some([
            r.round().clamp(0.0, 255.0) as u8,
            g.round().clamp(0.0, 255.0) as u8,
            b.round().clamp(0.0, 255.0) as u8,
        ]);
    }

    // Grayscale descriptor (Gry  is 0..100% black ink)
    if let Some(k_pct) = component(data, b"Gry ") {
        let v = ((1.0 - (k_pct / 100.0).clamp(0.0, 1.0)) * 255.0).round() as u8;
        return Some([v, v, v]);
    }

    // CMYK descriptor (0..100% ink)
    if let (Some(c), Some(m), Some(y), Some(k)) = (
        component(data, b"Cyn "),
        component(data, b"Mgnt"),
        component(data, b"Ylw "),
        component(data, b"Blck"),
    ) {
        let cf = (c / 100.0).clamp(0.0, 1.0);
        let mf = (m / 100.0).clamp(0.0, 1.0);
        let yf = (y / 100.0).clamp(0.0, 1.0);
        let kf = (k / 100.0).clamp(0.0, 1.0);
        return Some([
            (255.0 * (1.0 - cf) * (1.0 - kf)).round().clamp(0.0, 255.0) as u8,
            (255.0 * (1.0 - mf) * (1.0 - kf)).round().clamp(0.0, 255.0) as u8,
            (255.0 * (1.0 - yf) * (1.0 - kf)).round().clamp(0.0, 255.0) as u8,
        ]);
    }

    None
}

fn source_coordinate(pixel: usize, source: u32, preview: u32) -> i64 {
    (((pixel as u64 * 2 + 1) * source as u64) / (2 * preview as u64)) as i64
}

fn scale_bound(value: i32, source: u32, preview: u32, upper: bool) -> usize {
    // Keep even subpixel-sized layers represented in the preview.
    let value = (value as i64).clamp(0, source as i64) as u64;
    ((value * preview as u64 + if upper { source as u64 - 1 } else { 0 }) / source as u64) as usize
}

/// Fault-tolerant PackBits scanline decoder matching Photoshop's RLE encoding.
fn unpack_packbits(input: &[u8], output: &mut [u8]) {
    let mut i = 0usize;
    let mut pos = 0usize;
    while i < input.len() && pos < output.len() {
        let control = input[i] as i8;
        i += 1;
        if control >= 0 {
            let count = (control as usize) + 1;
            let take = count
                .min(input.len().saturating_sub(i))
                .min(output.len() - pos);
            output[pos..pos + take].copy_from_slice(&input[i..i + take]);
            i += take;
            pos += take;
        } else if control != -128 {
            let count = (1 - control as i16) as usize;
            if i >= input.len() {
                break;
            }
            let val = input[i];
            i += 1;
            let put = count.min(output.len() - pos);
            output[pos..pos + put].fill(val);
            pos += put;
        }
    }
    if pos < output.len() {
        output[pos..].fill(0);
    }
}

fn sample_plane(
    data: &[u8],
    wide: bool,
    depth: u16,
    rect: Rect,
    xs: &[i64],
    ys: &[i64],
    default: u8,
) -> KernelResult<Vec<u8>> {
    let stride = rect
        .width()
        .checked_mul((depth / 8) as usize)
        .ok_or_else(|| invalid("row too wide"))?;
    if stride > 128 * 1024 * 1024 {
        return Err(invalid("row too wide"));
    }
    let mut r = Reader::new(data);
    let compression = r.u16()?;
    if compression > 3 {
        return Err(invalid("unsupported channel compression"));
    }
    let table = if compression == 1 {
        let table_len = rect
            .height()
            .checked_mul(if wide { 4 } else { 2 })
            .ok_or_else(|| invalid("RLE table too large"))?;
        r.take(table_len)?
    } else {
        &[]
    };
    let mut lengths = Reader::new(table);
    let mut zip = if compression == 2 || compression == 3 {
        Some(ZlibDecoder::new(&data[r.pos..]))
    } else {
        None
    };
    let mut row = vec![0u8; stride];
    let mut output = vec![default; xs.len() * ys.len()];
    let mut next = 0usize;
    let sample_step = (depth / 8) as usize;

    for y in 0..rect.height() {
        let sy = y as i64 + rect.top as i64;
        while next < ys.len() && ys[next] < sy {
            next += 1;
        }
        if next == ys.len() {
            break;
        }
        let wanted = ys[next] == sy;
        match compression {
            0 => {
                let bytes = r.take(stride)?;
                if wanted {
                    row.copy_from_slice(bytes);
                }
            }
            1 => {
                let len = if wide {
                    lengths.u32()? as usize
                } else {
                    lengths.u16()? as usize
                };
                let bytes = r.take(len)?;
                if wanted {
                    unpack_packbits(bytes, &mut row);
                }
            }
            2 | 3 => {
                zip.as_mut()
                    .unwrap()
                    .read_exact(&mut row)
                    .map_err(|_| invalid("invalid ZIP channel"))?;
                if wanted && compression == 3 {
                    if depth == 8 {
                        for x in 1..row.len() {
                            row[x] = row[x].wrapping_add(row[x - 1]);
                        }
                    } else {
                        let mut previous = 0u16;
                        for pair in row.chunks_exact_mut(2) {
                            previous =
                                previous.wrapping_add(u16::from_be_bytes([pair[0], pair[1]]));
                            pair.copy_from_slice(&previous.to_be_bytes());
                        }
                    }
                }
            }
            _ => unreachable!(),
        }
        while next < ys.len() && ys[next] == sy {
            for (x, &sx) in xs.iter().enumerate() {
                let local = sx - rect.left as i64;
                if local >= 0 && local < rect.width() as i64 {
                    output[next * xs.len() + x] = row[local as usize * sample_step];
                }
            }
            next += 1;
        }
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{write::ZlibEncoder, Compression};
    use std::io::Write;

    fn make_soco_descriptor(r: f64, g: f64, b: f64) -> Vec<u8> {
        let mut data = Vec::new();
        for (key, value) in [(b"Rd  ", r), (b"Grn ", g), (b"Bl  ", b)] {
            data.extend_from_slice(&[0; 4]);
            data.extend_from_slice(key);
            data.extend_from_slice(b"doub");
            data.extend_from_slice(&value.to_be_bytes());
        }
        data
    }

    fn make_tagged_block(key: &[u8; 4], payload: &[u8], pad_to_4: bool) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"8BIM");
        out.extend_from_slice(key);
        out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        out.extend_from_slice(payload);
        let align = if pad_to_4 { 4 } else { 2 };
        let rem = payload.len() % align;
        if rem != 0 {
            out.resize(out.len() + (align - rem), 0);
        }
        out
    }

    #[test]
    fn solid_color_shape_with_user_mask_and_vmsk_parses_and_decodes() {
        // End-to-end binary PSD with a Photoshop-style shape layer:
        // - empty layer rect (0x0), SoCo solid color, channel -2 rasterized mask (2x2),
        // - mask parameters (flags & 16) with NO real mask (-3),
        // - a 2-byte-padded extra tag followed by a 4-byte-padded extra tag,
        // - a trailing global tagged block with 2-byte padding (must not break parse!).
        let w: u32 = 4;
        let h: u32 = 4;

        let mut rec = Vec::new();
        // Empty layer rect (0,0,0,0) as Photoshop writes for SoCo shape layers
        for _ in 0..4 {
            rec.extend_from_slice(&0i32.to_be_bytes());
        }
        // 1 channel: -2 (user mask = 2x2 raw: 2 compression bytes + 4 pixels = 6 bytes)
        rec.extend_from_slice(&1u16.to_be_bytes());
        rec.extend_from_slice(&(-2i16).to_be_bytes());
        rec.extend_from_slice(&6u32.to_be_bytes());
        rec.extend_from_slice(b"8BIMnorm");
        rec.push(255); // opacity
        rec.push(0); // clipping
        rec.push(0); // flags: visible
        rec.push(0); // filler

        // Mask data: 18-byte base + mask_params (flags=16 | 8, feather+density) = 38 bytes total,
        // NO real_mask! Previously `mask_data.len() >= 36` misread feather bytes as real_mask.
        let mut mask_data = Vec::new();
        mask_data.extend_from_slice(&1i32.to_be_bytes()); // top=1
        mask_data.extend_from_slice(&1i32.to_be_bytes()); // left=1
        mask_data.extend_from_slice(&3i32.to_be_bytes()); // bottom=3
        mask_data.extend_from_slice(&3i32.to_be_bytes()); // right=3
        mask_data.push(0); // default=0 (transparent outside 2x2 rect)
        mask_data.push(16 | 8); // flags: has params + rendered from vector
        mask_data.push(0x0F); // param_flags: user density+feather + vector density+feather (19 bytes)
        mask_data.push(255); // user density
        mask_data.extend_from_slice(&0.0f64.to_be_bytes()); // user feather
        mask_data.push(255); // vector density
        mask_data.extend_from_slice(&0.0f64.to_be_bytes()); // vector feather
        mask_data.push(0); // pad to 38 bytes

        let mut extra = Vec::new();
        extra.extend_from_slice(&(mask_data.len() as u32).to_be_bytes());
        extra.extend_from_slice(&mask_data);
        extra.extend_from_slice(&0u32.to_be_bytes()); // blending ranges
        // Pascal name "Shape" (len=5 -> 1+5=6 -> pad 2 -> 8)
        extra.push(5);
        extra.extend_from_slice(b"Shape");
        extra.extend_from_slice(&[0, 0]);
        // Tag with 4-byte padding (len=2 + 2 zero pad) followed by SoCo
        extra.extend_from_slice(&make_tagged_block(b"test", &[1, 2], true));
        extra.extend_from_slice(&make_tagged_block(
            b"SoCo",
            &make_soco_descriptor(12.0, 34.0, 56.0),
            false,
        ));
        // Inverted/empty vmsk must NOT overwrite the already-rasterized -2 mask
        let mut fake_vmsk = vec![0, 0, 0, 3, 0, 0, 0, 0];
        // A tiny closed rect far away at (0.9..0.95) that would erase (1..3, 1..3) if wrongly applied
        let mut sub_hdr = [0u8; 26];
        sub_hdr[1] = 0; // closed subpath
        sub_hdr[3] = 2; // 2 knots
        fake_vmsk.extend_from_slice(&sub_hdr);
        for &(nx, ny) in &[(0.9f64, 0.9f64), (0.95, 0.95)] {
            let mut k = [0u8; 26];
            k[1] = 2;
            let fy = ((ny * 16_777_216.0) as i32).to_be_bytes();
            let fx = ((nx * 16_777_216.0) as i32).to_be_bytes();
            for p in 0..3 {
                k[2 + p * 8..6 + p * 8].copy_from_slice(&fy);
                k[6 + p * 8..10 + p * 8].copy_from_slice(&fx);
            }
            fake_vmsk.extend_from_slice(&k);
        }
        extra.extend_from_slice(&make_tagged_block(b"vmsk", &fake_vmsk, false));

        rec.extend_from_slice(&(extra.len() as u32).to_be_bytes());
        rec.extend_from_slice(&extra);

        let mut layer_info = Vec::new();
        layer_info.extend_from_slice(&1i16.to_be_bytes());
        layer_info.extend_from_slice(&rec);
        // Channel -2 data: raw (0) + [255, 0, 128, 255]
        layer_info.extend_from_slice(&0u16.to_be_bytes());
        layer_info.extend_from_slice(&[255, 0, 128, 255]);
        if layer_info.len() % 2 == 1 {
            layer_info.push(0);
        }

        let mut layer_mask_sec = Vec::new();
        layer_mask_sec.extend_from_slice(&(layer_info.len() as u32).to_be_bytes());
        layer_mask_sec.extend_from_slice(&layer_info);
        // Global layer mask info = 0, followed by 2-byte-padded global tag
        layer_mask_sec.extend_from_slice(&0u32.to_be_bytes());
        layer_mask_sec.extend_from_slice(&make_tagged_block(b"Patt", &[0xAA, 0xBB], false));
        layer_mask_sec.extend_from_slice(&make_tagged_block(b"FMsk", &[0xCC, 0xDD], false));

        let mut psd_bytes = Vec::new();
        psd_bytes.extend_from_slice(b"8BPS");
        psd_bytes.extend_from_slice(&1u16.to_be_bytes());
        psd_bytes.extend_from_slice(&[0u8; 6]);
        psd_bytes.extend_from_slice(&4u16.to_be_bytes());
        psd_bytes.extend_from_slice(&h.to_be_bytes());
        psd_bytes.extend_from_slice(&w.to_be_bytes());
        psd_bytes.extend_from_slice(&8u16.to_be_bytes());
        psd_bytes.extend_from_slice(&3u16.to_be_bytes());
        psd_bytes.extend_from_slice(&0u32.to_be_bytes()); // color mode
        psd_bytes.extend_from_slice(&0u32.to_be_bytes()); // resources
        psd_bytes.extend_from_slice(&(layer_mask_sec.len() as u32).to_be_bytes());
        psd_bytes.extend_from_slice(&layer_mask_sec);

        let psd = NativePsd::parse(psd_bytes).unwrap();
        let (count, infos, _) = psd.layer_infos();
        assert_eq!(count, 1);
        assert_eq!(infos[0].width, 2);
        assert_eq!(infos[0].height, 2);
        assert!(psd.layers()[0].real_mask.is_none());

        let crop = psd.decode_crop(0, 4, 4).unwrap().unwrap();
        assert_eq!((crop.x0, crop.y0, crop.w, crop.h), (1, 1, 2, 2));
        assert_eq!(
            crop.pixels,
            [12, 34, 56, 255, 12, 34, 56, 0, 12, 34, 56, 128, 12, 34, 56, 255]
        );
    }

    #[test]
    fn empty_black_mask_hides_layer_instead_of_rendering_opaque() {
        let rect = Rect {
            top: 0,
            left: 0,
            bottom: 2,
            right: 2,
        };
        let layer = NativeLayer {
            rect,
            name: "MaskedOut".into(),
            opacity: 255,
            clipping: false,
            visible: true,
            effective_visible: true,
            blend: "Normal",
            group_path: vec![],
            divider: 0,
            channels: vec![Channel { id: -2, data: 0..2 }],
            mask: Some(Mask {
                rect: Rect::default(), // 0x0 empty mask
                default: 0,            // black = hidden everywhere
                flags: 0,
            }),
            real_mask: None,
            solid_color: Some([200, 100, 50]),
            vector_mask: None,
        };
        let psd = NativePsd {
            bytes: vec![0, 0],
            width: 2,
            height: 2,
            depth: 8,
            mode: 3,
            wide: false,
            layers: vec![layer],
        };
        assert!(psd.decode_crop(0, 2, 2).unwrap().is_none());
    }

    #[test]
    fn solid_color_descriptor_rgb_gray_cmyk() {
        let data = make_soco_descriptor(42.0, 127.0, 255.0);
        assert_eq!(solid_color_rgb(&data), Some([42, 127, 255]));
        assert_eq!(solid_color_rgb(&data[..15]), None);

        let mut gray = Vec::new();
        gray.extend_from_slice(&[0; 4]);
        gray.extend_from_slice(b"Gry ");
        gray.extend_from_slice(b"doub");
        gray.extend_from_slice(&20.0f64.to_be_bytes()); // 20% black -> 80% brightness = 204
        assert_eq!(solid_color_rgb(&gray), Some([204, 204, 204]));
    }

    #[test]
    fn samples_raw_rle_and_zip_planes() {
        let bounds = Rect {
            top: -1,
            left: 2,
            bottom: 1,
            right: 5,
        };
        let raw = [0, 0, 1, 2, 3, 4, 5, 6];
        let rle = [0, 1, 0, 4, 0, 4, 2, 1, 2, 3, 2, 4, 5, 6];
        let mut zip = ZlibEncoder::new(vec![0, 3], Compression::default());
        zip.write_all(&[1, 1, 1, 4, 1, 1]).unwrap();
        let zip = zip.finish().unwrap();
        for data in [&raw[..], &rle[..], &zip[..]] {
            assert_eq!(
                sample_plane(data, false, 8, bounds, &[1, 2, 4], &[0], 99).unwrap(),
                [99, 4, 6]
            );
        }
    }
}
