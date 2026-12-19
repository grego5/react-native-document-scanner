#pragma once
#include <opencv2/core.hpp>
#include <cstdint>
#include <span>
#include <vector>
namespace document_scanner::internal {
// The single luminance plane can be toned in place or written into a separate destination.
void ink(const cv::Mat& source, cv::Mat& into, const cv::Mat& blurred, const cv::Mat* ink,
         const cv::Mat& deepen, const cv::Mat& amount, const uint8_t* lut);
void ink(const std::vector<cv::Mat*>& channels, const std::vector<cv::Mat*>& blurred,
         const cv::Mat* ink, const cv::Mat& deepen, const cv::Mat& amount,
         const uint8_t* lut = nullptr);
void gain(cv::Mat& rgba, const cv::Mat& gain);
void divide(const cv::Mat& source, const std::vector<cv::Mat*>& into, const cv::Mat& level, const float* scales,
            cv::Mat* outGray = nullptr);
// Interleaved 3-channel [into] from 8-bit BGR planes whose luminance [luma] became [toned]: darker pixels scale
// toward black and brighter ones blend toward white, so hue holds and every channel stays in range.
void recolor(const std::vector<cv::Mat>& bgr, const cv::Mat& luma, const cv::Mat& toned, cv::Mat& into, bool rgb);
void grayDivide(const cv::Mat& source, cv::Mat& into, const cv::Mat& level,
                const float* weights, const float* gains, float scale);
void remap(const cv::Mat& source, cv::Mat& into, const double* inverse,
           const float* left, const float* right, const float* top, const float* bottom);
}
