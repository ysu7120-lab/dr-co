# 시험용 회의 음성 만들기: Windows 에 있는 한국어 합성 음성(Heami)으로 16kHz 모노 WAV 를 만든다. 실제 사람의 목소리는 쓰지 않는다.
param([string]$Script, [string]$Out)
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$s.SelectVoice("Microsoft Heami Desktop")
$fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$s.SetOutputToWaveFile($Out, $fmt)
$b = New-Object System.Speech.Synthesis.PromptBuilder
foreach ($l in [System.IO.File]::ReadAllLines($Script, [System.Text.Encoding]::UTF8)) { if ($l.Trim()) { $b.AppendText($l); $b.AppendBreak([TimeSpan]::FromMilliseconds(900)) } }
$s.Speak($b); $s.Dispose()
