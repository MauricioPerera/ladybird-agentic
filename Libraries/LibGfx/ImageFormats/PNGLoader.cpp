/*
 * Copyright (c) 2018-2024, Andreas Kling <andreas@ladybird.org>
 * Copyright (c) 2022, the SerenityOS developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#include <AK/Vector.h>
#include <LibGfx/ImageFormats/ExifOrientedBitmap.h>
#include <LibGfx/ImageFormats/ExifReader.h>
#include <LibGfx/ImageFormats/PNGLoader.h>
#include <LibGfx/ImageFormats/TIFFMetadata.h>
#include <png.h>

namespace Gfx {

struct PNGLoadingContext {
    AK_ALLOC_WITH_KMALLOC;

    ~PNGLoadingContext()
    {
        png_destroy_read_struct(&png_ptr, &info_ptr, nullptr);
    }

    png_structp png_ptr { nullptr };
    png_infop info_ptr { nullptr };

    ReadonlyBytes data;
    ReadonlyBytes read_data;
    IntSize size;
    IntSize unoriented_size;
    bool is_apng { false };
    u32 declared_frame_count { 0 };
    size_t frame_count { 1 };
    u32 loop_count { 0 };
    Vector<int> frame_durations;
    Optional<Media::CodingIndependentCodePoints> cicp;
    Optional<ByteBuffer> icc_profile;
    OwnPtr<ExifMetadata> exif_metadata;

    // These live as members so a libpng longjmp cannot bypass destructors for their heap storage.
    Vector<u8*> row_pointers;
    RefPtr<Bitmap> in_flight_bitmap;
    RefPtr<Bitmap> static_frame;

    // Incremental APNG decoding state. Only the current compositing canvas and the optional restore-previous canvas
    // are retained; requested frames are copied into shareable bitmaps owned by the caller.
    RefPtr<Bitmap> output_buffer;
    RefPtr<Bitmap> saved_output_buffer;
    size_t image_frames_decoded { 0 };
    size_t animation_frames_decoded { 0 };
    bool decoder_needs_restart { false };
    u8 current_frame_dispose_op { PNG_DISPOSE_OP_NONE };
    IntRect current_frame_rect;

    void clear_in_flight_decode_state()
    {
        row_pointers.clear();
        in_flight_bitmap = nullptr;
    }

    ErrorOr<void> scan_animation_frame_metadata();
    ErrorOr<NonnullRefPtr<Bitmap>> decode_frame(IntSize, bool shareable);
    ErrorOr<NonnullRefPtr<Bitmap>> orient_frame(NonnullRefPtr<Bitmap>);
    ErrorOr<void> restart_animation_decoding();
    ErrorOr<void> decode_next_animation_frame();
    ErrorOr<ImageFrameDescriptor> fallback_frame();
};

ErrorOr<NonnullOwnPtr<ImageDecoderPlugin>> PNGImageDecoderPlugin::create(ReadonlyBytes bytes)
{
    auto decoder = adopt_own(*new PNGImageDecoderPlugin(bytes));
    TRY(decoder->initialize());
    TRY(decoder->m_context->scan_animation_frame_metadata());
    return decoder;
}

PNGImageDecoderPlugin::PNGImageDecoderPlugin(ReadonlyBytes data)
    : m_context(adopt_own(*new PNGLoadingContext))
{
    m_context->data = data;
    m_context->read_data = data;
}

size_t PNGImageDecoderPlugin::first_animated_frame_index()
{
    return 0;
}

IntSize PNGImageDecoderPlugin::size()
{
    return m_context->size;
}

bool PNGImageDecoderPlugin::is_animated()
{
    return m_context->frame_count > 1;
}

size_t PNGImageDecoderPlugin::loop_count()
{
    return m_context->loop_count;
}

size_t PNGImageDecoderPlugin::frame_count()
{
    return m_context->frame_count;
}

int PNGImageDecoderPlugin::frame_duration(size_t index)
{
    if (index >= m_context->frame_durations.size())
        return 0;
    return m_context->frame_durations[index];
}

ErrorOr<ImageFrameDescriptor> PNGImageDecoderPlugin::frame(size_t index, Optional<IntSize>)
{
    auto& context = *m_context;
    if (index >= context.frame_count)
        return Error::from_errno(EINVAL);

    if (context.static_frame)
        return ImageFrameDescriptor { NonnullRefPtr { *context.static_frame }, 0 };

    bool const restart_decoder = context.decoder_needs_restart
        || (context.output_buffer && index + 1 < context.animation_frames_decoded);
    if (restart_decoder) {
        TRY(initialize());
        context.decoder_needs_restart = false;
    }

    // NOTE: We need to setjmp() here because libpng uses longjmp() for error handling. The bitmap and row-pointer
    // storage that may be live when libpng jumps is kept in the context above.
    if (auto error_value = setjmp(png_jmpbuf(context.png_ptr)); error_value) {
        if (error_value == EIO && context.in_flight_bitmap && !context.output_buffer && index == 0) {
            auto partial_frame = context.in_flight_bitmap.release_nonnull();
            context.clear_in_flight_decode_state();
            context.static_frame = TRY(context.orient_frame(move(partial_frame)));
            return ImageFrameDescriptor { NonnullRefPtr { *context.static_frame }, 0 };
        }

        context.clear_in_flight_decode_state();
        context.output_buffer = nullptr;
        context.saved_output_buffer = nullptr;
        context.decoder_needs_restart = true;
        if (index == 0)
            return context.fallback_frame();
        return Error::from_errno(error_value);
    }

    auto frame_or_error = [&]() -> ErrorOr<ImageFrameDescriptor> {
        if (!context.is_apng || context.frame_durations.is_empty()) {
            png_read_update_info(context.png_ptr, context.info_ptr);
            auto bitmap = TRY(context.decode_frame(context.unoriented_size, true));
            context.static_frame = TRY(context.orient_frame(move(bitmap)));
            return ImageFrameDescriptor { NonnullRefPtr { *context.static_frame }, 0 };
        }

        // Reset the decoder when requesting a frame before the currently composed frame.
        if (!context.output_buffer || restart_decoder) {
            png_read_update_info(context.png_ptr, context.info_ptr);
            TRY(context.restart_animation_decoding());
        }

        while (context.animation_frames_decoded <= index)
            TRY(context.decode_next_animation_frame());

        auto bitmap = TRY(context.output_buffer->to_bitmap_shareable_with_gpu_access());
        bitmap = TRY(context.orient_frame(move(bitmap)));
        return ImageFrameDescriptor { move(bitmap), context.frame_durations[index] };
    }();

    if (!frame_or_error.is_error())
        return frame_or_error.release_value();

    context.clear_in_flight_decode_state();
    context.output_buffer = nullptr;
    context.saved_output_buffer = nullptr;
    context.decoder_needs_restart = true;
    if (index == 0)
        return context.fallback_frame();
    return frame_or_error.release_error();
}

ErrorOr<Optional<Media::CodingIndependentCodePoints>> PNGImageDecoderPlugin::cicp()
{
    return m_context->cicp;
}

ErrorOr<Optional<ReadonlyBytes>> PNGImageDecoderPlugin::icc_data()
{
    if (m_context->icc_profile.has_value())
        return Optional<ReadonlyBytes>(*m_context->icc_profile);
    return OptionalNone {};
}

static void log_png_error(png_structp png_ptr, char const* error_message)
{
    dbgln("libpng error: {}", error_message);
    png_longjmp(png_ptr, 1);
}

static void log_png_warning(png_structp, char const* warning_message)
{
    dbgln("libpng warning: {}", warning_message);
}

ErrorOr<void> PNGImageDecoderPlugin::initialize()
{
    png_destroy_read_struct(&m_context->png_ptr, &m_context->info_ptr, nullptr);
    m_context->read_data = m_context->data;

    m_context->png_ptr = png_create_read_struct(PNG_LIBPNG_VER_STRING, nullptr, nullptr, nullptr);
    if (!m_context->png_ptr)
        return Error::from_string_view("Failed to allocate read struct"sv);

    m_context->info_ptr = png_create_info_struct(m_context->png_ptr);
    if (!m_context->info_ptr) {
        return Error::from_string_view("Failed to allocate info struct"sv);
    }

    if (auto error_value = setjmp(png_jmpbuf(m_context->png_ptr)); error_value) {
        return Error::from_errno(error_value);
    }

    png_set_read_fn(m_context->png_ptr, &m_context->read_data, [](png_structp png_ptr, png_bytep data, png_size_t length) {
        auto* read_data = reinterpret_cast<ReadonlyBytes*>(png_get_io_ptr(png_ptr));
        if (read_data->size() < length)
            png_longjmp(png_ptr, EIO);
        memcpy(data, read_data->data(), length);
        *read_data = read_data->slice(length);
        // Let libpng inflate the available bytes even when the file ends inside an IDAT chunk.
        if (!read_data->is_empty() && read_data->size() < png_get_compression_buffer_size(png_ptr))
            png_set_compression_buffer_size(png_ptr, read_data->size());
    });

    png_set_error_fn(m_context->png_ptr, nullptr, log_png_error, log_png_warning);

    png_read_info(m_context->png_ptr, m_context->info_ptr);

    u32 width = 0;
    u32 height = 0;
    int bit_depth = 0;
    int color_type = 0;
    int interlace_type = 0;
    png_get_IHDR(m_context->png_ptr, m_context->info_ptr, &width, &height, &bit_depth, &color_type, &interlace_type, nullptr, nullptr);
    m_context->unoriented_size = { static_cast<int>(width), static_cast<int>(height) };
    m_context->size = m_context->unoriented_size;

    m_context->declared_frame_count = 0;
    m_context->loop_count = 0;
    m_context->is_apng = png_get_acTL(m_context->png_ptr, m_context->info_ptr, &m_context->declared_frame_count, &m_context->loop_count);

    if (color_type == PNG_COLOR_TYPE_PALETTE)
        png_set_palette_to_rgb(m_context->png_ptr);

    if (color_type == PNG_COLOR_TYPE_GRAY && bit_depth < 8)
        png_set_expand_gray_1_2_4_to_8(m_context->png_ptr);

    if (png_get_valid(m_context->png_ptr, m_context->info_ptr, PNG_INFO_tRNS))
        png_set_tRNS_to_alpha(m_context->png_ptr);

    if (bit_depth == 16)
        png_set_strip_16(m_context->png_ptr);

    if (color_type == PNG_COLOR_TYPE_GRAY || color_type == PNG_COLOR_TYPE_GRAY_ALPHA)
        png_set_gray_to_rgb(m_context->png_ptr);

    if (interlace_type != PNG_INTERLACE_NONE)
        png_set_interlace_handling(m_context->png_ptr);

    png_set_filler(m_context->png_ptr, 0xFF, PNG_FILLER_AFTER);
    png_set_bgr(m_context->png_ptr);

    png_byte color_primaries { 0 };
    png_byte transfer_function { 0 };
    png_byte matrix_coefficients { 0 };
    png_byte video_full_range_flag { 0 };
    if (png_get_cICP(m_context->png_ptr, m_context->info_ptr, &color_primaries, &transfer_function, &matrix_coefficients, &video_full_range_flag)) {
        Media::ColorPrimaries cp { color_primaries };
        Media::TransferCharacteristics tc { transfer_function };
        Media::MatrixCoefficients mc { matrix_coefficients };
        Media::VideoFullRangeFlag rf { video_full_range_flag };
        m_context->cicp = Media::CodingIndependentCodePoints { cp, tc, mc, rf };
    } else {
        char* profile_name = nullptr;
        int compression_type = 0;
        u8* profile_data = nullptr;
        u32 profile_len = 0;
        if (png_get_iCCP(m_context->png_ptr, m_context->info_ptr, &profile_name, &compression_type, &profile_data, &profile_len))
            m_context->icc_profile = TRY(ByteBuffer::copy(profile_data, profile_len));
    }

    u8* exif_data = nullptr;
    u32 exif_length = 0;
    int const num_exif_chunks = png_get_eXIf_1(m_context->png_ptr, m_context->info_ptr, &exif_length, &exif_data);
    if (num_exif_chunks > 0)
        m_context->exif_metadata = TRY(TIFF::read_exif_metadata({ exif_data, exif_length }));

    if (m_context->exif_metadata) {
        auto orientation = m_context->exif_metadata->orientation().value_or(TIFF::Orientation::Default);
        m_context->size = ExifOrientedBitmap::oriented_size(m_context->unoriented_size, orientation);
    }

    return {};
}

static u32 read_big_endian_u32(ReadonlyBytes bytes)
{
    return (static_cast<u32>(bytes[0]) << 24)
        | (static_cast<u32>(bytes[1]) << 16)
        | (static_cast<u32>(bytes[2]) << 8)
        | static_cast<u32>(bytes[3]);
}

static u16 read_big_endian_u16(ReadonlyBytes bytes)
{
    return (static_cast<u16>(bytes[0]) << 8) | static_cast<u16>(bytes[1]);
}

static int apng_frame_duration(u16 delay_num, u16 delay_den)
{
    if (delay_num == 0)
        return 1;
    u32 const denominator = delay_den != 0 ? static_cast<u32>(delay_den) : 100u;
    auto duration_ms = (static_cast<u32>(delay_num) * 1000) / denominator;
    if (duration_ms > INT_MAX)
        return INT_MAX;
    return static_cast<int>(duration_ms);
}

ErrorOr<void> PNGLoadingContext::scan_animation_frame_metadata()
{
    frame_durations.clear();
    frame_count = 1;

    if (!is_apng || data.size() < 8)
        return {};

    // Scan only chunk framing and fcTL delays. The number of retained entries is bounded by both the declared frame
    // count and the encoded input size; pixel data remains undecoded until frame() requests it.
    auto chunks = data.slice(8);
    while (chunks.size() >= 12) {
        auto chunk_data_size = read_big_endian_u32(chunks);
        if (chunk_data_size > chunks.size() - 12)
            break;

        auto chunk_type = chunks.slice(4, 4);
        auto chunk_data = chunks.slice(8, chunk_data_size);
        if (chunk_type == "fcTL"sv.bytes() && chunk_data_size == 26 && frame_durations.size() < declared_frame_count) {
            auto delay_num = read_big_endian_u16(chunk_data.slice(20, 2));
            auto delay_den = read_big_endian_u16(chunk_data.slice(22, 2));
            TRY(frame_durations.try_append(apng_frame_duration(delay_num, delay_den)));
        }
        if (chunk_type == "IEND"sv.bytes())
            break;

        chunks = chunks.slice(static_cast<size_t>(chunk_data_size) + 12);
    }

    frame_count = frame_durations.size();
    if (frame_count == 0)
        frame_count = 1;

    return {};
}

ErrorOr<NonnullRefPtr<Bitmap>> PNGLoadingContext::orient_frame(NonnullRefPtr<Bitmap> bitmap)
{
    if (!exif_metadata)
        return bitmap;

    auto orientation = exif_metadata->orientation().value_or(TIFF::Orientation::Default);
    if (orientation == TIFF::Orientation::Default)
        return bitmap;

    auto oriented_bitmap = TRY(ExifOrientedBitmap::create(orientation, bitmap->size(), bitmap->format()));
    for (int y = 0; y < bitmap->height(); ++y) {
        for (int x = 0; x < bitmap->width(); ++x) {
            auto pixel = bitmap->get_pixel(x, y);
            oriented_bitmap.set_pixel(x, y, pixel.value());
        }
    }

    return oriented_bitmap.bitmap();
}

// The APNG output buffer and its frames are BGRA8888 with unpremultiplied alpha. These helpers take the same steps as
// Skia takes when it draws such a bitmap onto such a buffer: premultiply both, blend, and unpremultiply.

template<typename Callback>
static void for_each_frame_pixel(Bitmap& output_buffer, IntPoint location, Bitmap const& source, IntRect source_rect, Callback callback)
{
    auto destination_rect = IntRect { location, source_rect.size() }.intersected(output_buffer.rect());
    auto source_offset = source_rect.location() - location;
    for (int y = destination_rect.top(); y < destination_rect.bottom(); ++y) {
        auto* destination_pixel = output_buffer.scanline_u8(y) + destination_rect.left() * 4;
        auto const* source_pixel = source.scanline_u8(y + source_offset.y()) + (destination_rect.left() + source_offset.x()) * 4;
        for (int x = 0; x < destination_rect.width(); ++x, destination_pixel += 4, source_pixel += 4)
            callback(destination_pixel, source_pixel);
    }
}

// The source pixels replace the output buffer pixels. A pixel with no alpha also loses its color.
static void copy_frame_pixels(Bitmap& output_buffer, IntPoint location, Bitmap const& source, IntRect source_rect)
{
    for_each_frame_pixel(output_buffer, location, source, source_rect, [](u8* destination, u8 const* source) {
        __builtin_memcpy(destination, source, 4);
        if (source[3] == 0)
            __builtin_memset(destination, 0, 3);
    });
}

// The source pixels go over the output buffer pixels with a simple OVER operation.
static void blend_frame_pixels(Bitmap& output_buffer, IntPoint location, Bitmap const& source)
{
    for_each_frame_pixel(output_buffer, location, source, source.rect(), [](u8* destination, u8 const* source) {
        auto source_alpha = source[3];
        if (source_alpha == 255) {
            __builtin_memcpy(destination, source, 4);
            return;
        }
        if (source_alpha == 0) {
            if (destination[3] == 0)
                __builtin_memset(destination, 0, 3);
            return;
        }
        constexpr float k = 1 / 255.0f;
        float sa = source_alpha * k;
        float da = destination[3] * k;
        float result_alpha = da * (1.0f - sa) + sa;
        float scale = 1.0f / result_alpha;
        for (int channel = 0; channel < 3; ++channel) {
            float sc = (source[channel] * k) * sa;
            float dc = (destination[channel] * k) * da;
            float result = (dc * (1.0f - sa) + sc) * scale;
            destination[channel] = static_cast<u8>(__builtin_rintf(clamp(result * 255.0f, 0.0f, 255.0f)));
        }
        destination[3] = static_cast<u8>(__builtin_rintf(clamp(result_alpha * 255.0f, 0.0f, 255.0f)));
    });
}

static void clear_frame_pixels(Bitmap& output_buffer, IntRect rect)
{
    rect.intersect(output_buffer.rect());
    for (int y = rect.top(); y < rect.bottom(); ++y)
        __builtin_memset(output_buffer.scanline_u8(y) + rect.left() * 4, 0, rect.width() * 4);
}

ErrorOr<NonnullRefPtr<Bitmap>> PNGLoadingContext::decode_frame(IntSize frame_size, bool shareable)
{
    // Allocate into the member so the bitmap survives a potential libpng longjmp out of png_read_image().
    if (shareable)
        in_flight_bitmap = TRY(Bitmap::create_shareable_with_gpu_access(BitmapFormat::BGRA8888, AlphaType::Unpremultiplied, frame_size));
    else
        in_flight_bitmap = TRY(Bitmap::create(BitmapFormat::BGRA8888, AlphaType::Unpremultiplied, frame_size));

    TRY(row_pointers.try_resize_and_keep_capacity(frame_size.height()));

    // A partial static frame keeps pixels that libpng never wrote transparent, including between interlace passes.
    if (!output_buffer)
        __builtin_memset(in_flight_bitmap->begin(), 0, in_flight_bitmap->size_in_bytes());

    for (auto i = 0; i < frame_size.height(); ++i)
        row_pointers[i] = in_flight_bitmap->scanline_u8(i);

    png_read_image(png_ptr, row_pointers.data());
    row_pointers.clear();
    return in_flight_bitmap.release_nonnull();
}

ErrorOr<void> PNGLoadingContext::restart_animation_decoding()
{
    if (output_buffer) {
        __builtin_memset(output_buffer->begin(), 0, output_buffer->size_in_bytes());
    } else {
        // At the beginning of each play, the compositing canvas is fully transparent black.
        output_buffer = TRY(Bitmap::create(BitmapFormat::BGRA8888, AlphaType::Unpremultiplied, unoriented_size));
        __builtin_memset(output_buffer->begin(), 0, output_buffer->size_in_bytes());
    }

    image_frames_decoded = 0;
    animation_frames_decoded = 0;
    current_frame_dispose_op = PNG_DISPOSE_OP_NONE;
    current_frame_rect = {};
    return {};
}

ErrorOr<void> PNGLoadingContext::decode_next_animation_frame()
{
    if (animation_frames_decoded > 0) {
        switch (current_frame_dispose_op) {
        case PNG_DISPOSE_OP_NONE:
            break;
        case PNG_DISPOSE_OP_BACKGROUND:
            clear_frame_pixels(*output_buffer, current_frame_rect);
            break;
        case PNG_DISPOSE_OP_PREVIOUS:
            if (!saved_output_buffer)
                return Error::from_string_literal("PNGImageDecoderPlugin: Missing restore-previous canvas");
            copy_frame_pixels(*output_buffer, current_frame_rect.location(), *saved_output_buffer, current_frame_rect);
            break;
        default:
            return Error::from_string_literal("PNGImageDecoderPlugin: Invalid APNG disposal operation");
        }
    }

    // A valid APNG may have one default image that is not part of its animation.
    size_t const maximum_image_frames = frame_count + 1;
    while (image_frames_decoded < maximum_image_frames) {
        png_read_frame_head(png_ptr, info_ptr);

        u32 width = 0;
        u32 height = 0;
        u32 x = 0;
        u32 y = 0;
        u16 delay_num = 0;
        u16 delay_den = 0;
        u8 dispose_op = PNG_DISPOSE_OP_NONE;
        u8 blend_op = PNG_BLEND_OP_SOURCE;

        bool const has_fcTL = png_get_valid(png_ptr, info_ptr, PNG_INFO_fcTL);
        if (has_fcTL) {
            png_get_next_frame_fcTL(png_ptr, info_ptr, &width, &height, &x, &y, &delay_num, &delay_den, &dispose_op, &blend_op);
        } else {
            width = png_get_image_width(png_ptr, info_ptr);
            height = png_get_image_height(png_ptr, info_ptr);
        }

        auto decoded_frame_bitmap = TRY(decode_frame({ width, height }, false));
        ++image_frames_decoded;

        // The default image is decoded but does not affect an animation whose first fcTL follows IDAT.
        if (!has_fcTL)
            continue;

        auto frame_rect = IntRect { static_cast<int>(x), static_cast<int>(y), static_cast<int>(width), static_cast<int>(height) };
        if (dispose_op == PNG_DISPOSE_OP_PREVIOUS) {
            if (!saved_output_buffer)
                saved_output_buffer = TRY(output_buffer->clone());
            else
                __builtin_memcpy(saved_output_buffer->begin(), output_buffer->begin(), output_buffer->size_in_bytes());
        }

        switch (blend_op) {
        case PNG_BLEND_OP_SOURCE:
            copy_frame_pixels(*output_buffer, frame_rect.location(), *decoded_frame_bitmap, decoded_frame_bitmap->rect());
            break;
        case PNG_BLEND_OP_OVER:
            blend_frame_pixels(*output_buffer, frame_rect.location(), *decoded_frame_bitmap);
            break;
        default:
            return Error::from_string_literal("PNGImageDecoderPlugin: Invalid APNG blend operation");
        }

        current_frame_dispose_op = dispose_op;
        current_frame_rect = frame_rect;
        ++animation_frames_decoded;
        return {};
    }

    return Error::from_string_literal("PNGImageDecoderPlugin: Missing APNG frame data");
}

ErrorOr<ImageFrameDescriptor> PNGLoadingContext::fallback_frame()
{
    auto bitmap = TRY(Bitmap::create_shareable_with_gpu_access(BitmapFormat::BGRA8888, AlphaType::Premultiplied, size));
    static_frame = move(bitmap);
    is_apng = false;
    frame_count = 1;
    frame_durations.clear();
    return ImageFrameDescriptor { NonnullRefPtr { *static_frame }, 0 };
}

PNGImageDecoderPlugin::~PNGImageDecoderPlugin() = default;

bool PNGImageDecoderPlugin::sniff(ReadonlyBytes data)
{
    auto constexpr png_signature_size_in_bytes = 8;
    if (data.size() < png_signature_size_in_bytes)
        return false;
    return png_sig_cmp(data.data(), 0, png_signature_size_in_bytes) == 0;
}

Optional<Metadata const&> PNGImageDecoderPlugin::metadata()
{
    if (m_context->exif_metadata)
        return *m_context->exif_metadata;
    return OptionalNone {};
}

}
